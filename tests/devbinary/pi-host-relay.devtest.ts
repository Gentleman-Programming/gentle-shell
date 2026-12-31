import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { __testing, createGentleAiExtension } from "../../extensions/gentle-ai.ts";
import { resolveGentleAiBinary } from "../../lib/gentle-ai-binary.ts";
import type { InProcessReviewerRegistry } from "../../lib/inprocess-reviewer.ts";
import { gentleAiProcessEnvironment, NativeReviewCliV216, type ExecFileAdapter, type NativeReviewCli } from "../../lib/native-review-cli.ts";
import { REVIEW_HOST_RELAY_FAILURE, ReviewHostRelayError, reviewHostRelaySlots, runReviewHostRelaySlot } from "../../lib/review-host-relay.ts";
import { GENTLE_PI_REVIEW_RELAY_CONTRACT, GENTLE_PI_REVIEW_RELAY_CONTRACT_ENV } from "../../lib/review-relay-contract.ts";
import { decodeReviewConsentV3, decodeReviewStartV4, decodeReviewStatusV3 } from "../../lib/review-integration-v2.ts";
import { requireDevBinary } from "../support/native-binary-gate.ts";

// gentle-pi#311 P4 / P3: lens captures run one in-process reviewer completion
// through the live model registry (lib/inprocess-reviewer.ts), with no child
// process, no `piExecutable`/`-e` forwarding, and no extension allowlist.
// gentle-ai's v9 contract makes the refuter and targeted-validator role
// captures host-mediated the same way (P3): each carries a submission
// descriptor alongside `--materialize=true`, runs through the SAME relay
// seam, and reaches the SAME `fauxReviewerFor` fixture — there is no
// Go-owned `pi` subprocess left to fake on PATH for either role. The devtests
// below inject a fake reviewer registry instead of a fake `pi` binary for
// every one of these legs.

// ---------------------------------------------------------------------------
// Fake reviewer registry (gentle-pi#311 P4) — registers pi-ai's own faux
// provider, the SAME api-registry the real `completeSimple` dispatches
// through in production, so the real `runInProcessReviewer` -> real
// `completeSimple` path runs end-to-end with no network and no child
// process. The scripted response reads the frozen prompt's
// `GENTLE_AI_REVIEW_BINDING` line for the subject_hash the real Go admission
// requires, exactly like the fake pi child this replaced. `enqueue` must be
// called once per expected completion (the faux provider's response queue is
// FIFO and errors once exhausted).
// ---------------------------------------------------------------------------
interface FauxReviewerCall {
	promptText: string;
	subjectHash: string | undefined;
}
function fauxReviewerFor(buildResponseText: (subjectHash: string | undefined, promptText: string) => string) {
	const id = randomUUID();
	const provider = `dev-binary-faux-reviewer-${id}`;
	const faux = registerFauxProvider({ api: provider, provider, models: [{ id: "dev-fixture" }] });
	const calls: FauxReviewerCall[] = [];
	const enqueue = () => {
		faux.appendResponses([(context: Context): AssistantMessage => {
			const content = context.messages[0]?.content;
			const textPart = Array.isArray(content) ? content.find((part) => part.type === "text") : undefined;
			const promptText = (textPart as { text?: string } | undefined)?.text ?? "";
			const newline = promptText.indexOf("\n");
			const firstLine = newline === -1 ? promptText : promptText.slice(0, newline);
			const prefix = "GENTLE_AI_REVIEW_BINDING ";
			const subjectHash = firstLine.startsWith(prefix) ? (JSON.parse(firstLine.slice(prefix.length)) as { subject_hash?: string }).subject_hash : undefined;
			calls.push({ promptText, subjectHash });
			return fauxAssistantMessage(buildResponseText(subjectHash, promptText));
		}]);
	};
	const model = faux.getModel() as unknown as Model<Api>;
	const registry: InProcessReviewerRegistry = {
		find: () => model,
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }),
	};
	return { registry, selection: `${model.provider}/${model.id}`, routingKey: "review-risk", enqueue, calls };
}

// Synthetic corroboration for fixture findings, not an actual model verdict.
function corroboratingRefuterFixture() {
	return fauxReviewerFor((_subjectHash, promptText) => {
		const requests = promptText.split(/\r?\n/).flatMap(line => {
			try {
				const value = JSON.parse(line) as Record<string, unknown>;
				return value?.schema === "gentle-ai.review-provider-refuter-request/v1" ? [value] : [];
			} catch { return []; }
		});
		assert.equal(requests.length, 1, "one provider-materialized refuter request must bind the synthetic response");
		const request = requests[0]!;
		assert.ok(Array.isArray(request.claims) && request.claims.length > 0);
		return JSON.stringify({
			refuter_request_hash: stringValue(request.request_hash, "refuter request hash"),
			results: request.claims.map(claim => ({ finding_id: stringValue(record(claim, "refuter claim").finding_id, "finding id"), outcome: "corroborated", proof_refs: ["synthetic fixture: supplied candidate finding corroborated"] })),
		});
	});
}

const DEV_BINARY = process.env.GENTLE_AI_DEV_BINARY;
const RELAY_DEV_BINARY = process.env.GENTLE_PI_GENTLE_AI_DEV_BINARY;
const primaryDevBinaryGate = requireDevBinary({
	devBinaryPath: DEV_BINARY,
	exists: typeof DEV_BINARY === "string" && DEV_BINARY.length > 0 && isAbsolute(DEV_BINARY) && existsSync(DEV_BINARY),
	env: process.env,
});
const relayDevBinaryGate = requireDevBinary({
	devBinaryPath: RELAY_DEV_BINARY,
	exists: typeof RELAY_DEV_BINARY === "string" && RELAY_DEV_BINARY.length > 0 && isAbsolute(RELAY_DEV_BINARY) && existsSync(RELAY_DEV_BINARY),
	env: process.env,
});
const RUNNABLE = primaryDevBinaryGate.run && relayDevBinaryGate.run;
if (primaryDevBinaryGate.run === false) console.log(`tests/devbinary/pi-host-relay.devtest.ts: ${primaryDevBinaryGate.reason}`);
if (relayDevBinaryGate.run === false) console.log(`tests/devbinary/pi-host-relay.devtest.ts: ${relayDevBinaryGate.reason}`);

const ZERO_FINDING_PATHS = Object.freeze([".github/workflows/relay.yml"]);

interface RegisteredTool {
	execute: (toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, context: ExtensionContext) => Promise<{ details?: unknown }>;
}

function git(cwd: string, ...arguments_: string[]): string {
	return execFileSync("git", arguments_, { cwd, encoding: "utf8" }).trim();
}

function makeTreeWritable(path: string): void {
	chmodSync(path, 0o700);
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const entryPath = join(path, entry.name);
		if (entry.isDirectory()) makeTreeWritable(entryPath);
		else chmodSync(entryPath, 0o600);
	}
}

function repository(t: test.TestContext, prefix: string): string {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => {
		makeTreeWritable(cwd);
		rmSync(cwd, { recursive: true, force: true });
	});
	git(cwd, "init", "-b", "main");
	git(cwd, "config", "user.email", "relay-devtest@example.invalid");
	git(cwd, "config", "user.name", "Pi Host Relay Devtest");
	writeFileSync(join(cwd, "app.ts"), "export const value = 1;\n");
	git(cwd, "add", "app.ts");
	git(cwd, "commit", "-qm", "initial");
	return cwd;
}

function record(value: unknown, name: string): Record<string, unknown> {
	assert.equal(typeof value, "object", `${name} must be an object`);
	assert.notEqual(value, null, `${name} must not be null`);
	assert.equal(Array.isArray(value), false, `${name} must not be an array`);
	return value as Record<string, unknown>;
}

function stringValue(value: unknown, name: string): string {
	assert.equal(typeof value, "string", `${name} must be a string`);
	return value as string;
}

function reviewEnvironment(home: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, "AppData", "Roaming"),
		LOCALAPPDATA: join(home, "AppData", "Local"),
		GENTLE_AI_HOME: join(home, "gentle-ai"),
		GENTLE_AI_PI_CONFIG_DIR: join(home, "pi-native"),
		XDG_CONFIG_HOME: join(home, "config"),
		[GENTLE_PI_REVIEW_RELAY_CONTRACT_ENV]: GENTLE_PI_REVIEW_RELAY_CONTRACT,
	};
}

function candidateJson(binary: string, cwd: string, arguments_: readonly string[], environment: NodeJS.ProcessEnv): unknown {
	const stdout = execFileSync(binary, arguments_, { cwd, encoding: "utf8", env: environment });
	return JSON.parse(stdout) as unknown;
}

function candidateStatus(binary: string, sessionCwd: string, requestedCwd: string, environment: NodeJS.ProcessEnv, lineage?: string, selectors: readonly string[] = []) {
	return decodeReviewStatusV3(candidateJson(binary, sessionCwd, [
		"review", "status", "--cwd", requestedCwd,
		"--contract", "gentle-ai.review-integration/v2", "--agent", "pi", "--next-transition",
		...selectors,
		...(lineage === undefined ? [] : ["--lineage", lineage]),
	], environment));
}

function enableGlobalReview(binary: string, sessionCwd: string, cwd: string, environment: NodeJS.ProcessEnv): void {
	const enabled = record(candidateJson(binary, sessionCwd, [
		"review", "mode", "enable", "--scope", "global", "--cwd", cwd, "--json",
	], environment), "global mode enable");
	assert.equal(record(enabled.status, "global mode enable status").effective, "on");
	const status = record(candidateJson(binary, sessionCwd, [
		"review", "mode", "status", "--cwd", cwd, "--json",
	], environment), "global mode status");
	assert.equal(record(status.status, "global mode status result").effective, "on");
}

interface RegisteredReviewTools {
	controller: RegisteredTool;
	capture: RegisteredTool;
	run?: RegisteredTool;
}

function reviewToolsForNative(nativeReviewCli: NativeReviewCli, processEnv?: NodeJS.ProcessEnv): RegisteredReviewTools {
	const tools = new Map<string, RegisteredTool>();
	createGentleAiExtension({ nativeReviewCli, processEnv } as unknown as Parameters<typeof createGentleAiExtension>[0])({
		on() {},
		registerTool(definition: RegisteredTool & { name: string }) { tools.set(definition.name, definition); },
		registerCommand() {},
	} as unknown as ExtensionAPI);
	const controller = tools.get("gentle_review");
	const capture = tools.get("gentle_review_capture");
	assert.ok(controller, "gentle_review controller must be registered");
	assert.ok(capture, "gentle_review_capture must be registered");
	return { controller: controller!, capture: capture!, run: tools.get("gentle_review_run") };
}

function controllerForNative(nativeReviewCli: NativeReviewCli): RegisteredTool {
	return reviewToolsForNative(nativeReviewCli).controller;
}

function parsedCollectBinding(binding: string): Record<string, unknown> {
	return record(JSON.parse(binding) as unknown, "public collectBinding");
}

function collectBindingsFor(details: unknown, captureOperation: string): readonly string[] {
	const bindings = record(details, "public STATUS details").collectBindings;
	assert.ok(Array.isArray(bindings), `public STATUS must publish collectBindings: ${JSON.stringify(details)}`);
	return bindings
		.map((value) => stringValue(record(value, "public collectBinding entry").collectBinding, "public collectBinding"))
		.filter((binding) => parsedCollectBinding(binding).captureOperation === captureOperation);
}

function collectBindingFor(details: unknown, captureOperation: string): string {
	const matches = collectBindingsFor(details, captureOperation);
	assert.equal(matches.length, 1, `public STATUS must publish exactly one ${captureOperation} binding`);
	return matches[0]!;
}

function collectBindingArgument(binding: string, name: string): string {
	const arguments_ = parsedCollectBinding(binding).arguments;
	assert.ok(Array.isArray(arguments_), "public collectBinding must carry arguments");
	const matches = arguments_
		.map((value) => record(value, "public collectBinding argument"))
		.filter((argument) => argument.name === name)
		.map((argument) => stringValue(argument.value, `public collectBinding ${name}`));
	assert.equal(matches.length, 1, `public collectBinding must carry exactly one ${name} argument`);
	return matches[0]!;
}

function collectBindingArgumentTokens(binding: string): readonly string[] {
	const arguments_ = parsedCollectBinding(binding).arguments;
	assert.ok(Array.isArray(arguments_), "public collectBinding must carry arguments");
	return arguments_.map((value) => {
		const argument = record(value, "public collectBinding argument");
		const token = argument.token;
		return typeof token === "string" ? token : `--${stringValue(argument.name, "public collectBinding argument name")}=${stringValue(argument.value, "public collectBinding argument value")}`;
	});
}

function publicStatusProjectionPaths(details: unknown): readonly string[] {
	const result = record(details, "public STATUS details").result;
	const projection = record(record(result, "public STATUS result").projection, "public STATUS projection");
	const paths = projection.paths;
	assert.ok(Array.isArray(paths), "public STATUS projection must carry paths");
	return paths.map((path) => stringValue(path, "public STATUS projection path"));
}

function crossRepositoryController(binary: string, sessionCwd: string, environment: NodeJS.ProcessEnv): RegisteredTool {
	const native = {
		targetStatus: async (request: { cwd: string; lineageId?: string }) => candidateStatus(binary, sessionCwd, request.cwd, environment, request.lineageId),
	} as unknown as NativeReviewCli;
	return controllerForNative(native);
}

interface NativeProcessCall {
	arguments: readonly string[];
	cwd: string;
	stdout?: string;
	boundSelectionContract?: string;
}

function processText(value: unknown): string {
	if (typeof value === "string") return value;
	return Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

function devNativeCli(binary: string, environment: NodeJS.ProcessEnv, calls: NativeProcessCall[]): NativeReviewCliV216 {
	const adapter: ExecFileAdapter = async (request) => {
		const env = gentleAiProcessEnvironment(environment, request.boundSelection);
		try {
			const stdout = execFileSync(request.file, request.arguments, {
				cwd: request.cwd,
				encoding: "utf8",
				env,
				timeout: request.timeoutMs,
				maxBuffer: request.maxBufferBytes,
			});
			calls.push({ arguments: [...request.arguments], cwd: request.cwd, stdout, boundSelectionContract: env.GENTLE_AI_BOUND_SELECTION_CONTRACT });
			return {
				stdout,
				stderr: "",
				exitCode: 0,
				signal: null,
				timedOut: false,
				outputLimitExceeded: false,
			};
		} catch (error) {
			calls.push({ arguments: [...request.arguments], cwd: request.cwd });
			const failure = error as NodeJS.ErrnoException & {
				stdout?: string | Buffer;
				stderr?: string | Buffer;
				status?: number;
				signal?: NodeJS.Signals | null;
				killed?: boolean;
			};
			return {
				stdout: processText(failure.stdout),
				stderr: processText(failure.stderr),
				exitCode: typeof failure.status === "number" ? failure.status : 1,
				signal: failure.signal ?? null,
				timedOut: failure.killed === true,
				outputLimitExceeded: failure.code === "ENOBUFS" || failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
			};
		}
	};
	return new NativeReviewCliV216(adapter, binary);
}

function sessionContext(cwd: string): ExtensionContext {
	return { cwd, hasUI: false, ui: { notify() {} } } as unknown as ExtensionContext;
}

// This A -> B journey deliberately stops immediately after one Go-admitted
// reviewer capture. It proves real Pi relay transport and root continuity, but
// does not manufacture the remaining reviewer, refuter, validator, or approval
// transitions.
test("dev-binary: Pi host relay captures one real B-target slot from an A-session without reoffering it", { skip: !RUNNABLE }, async (t) => {
	const sessionA = repository(t, "gentle-pi-relay-session-a-");
	const targetB = repository(t, "gentle-pi-relay-target-b-");
	const nestedTarget = join(targetB, "nested");
	mkdirSync(nestedTarget);
	const workflowDirectory = join(targetB, ".github", "workflows");
	mkdirSync(workflowDirectory, { recursive: true });
	const workflow = join(workflowDirectory, "relay.yml");
	writeFileSync(workflow, "name: relay\non: push\n");
	git(targetB, "add", ".github/workflows/relay.yml");
	git(targetB, "commit", "-qm", "workflow baseline");
	writeFileSync(workflow, "name: relay\non: push\njobs:\n  relay:\n    runs-on: ubuntu-latest\n");
	writeFileSync(join(targetB, "selected.txt"), "selected relay input\n");
	writeFileSync(join(targetB, "excluded.txt"), "excluded relay input\n");

	const canonicalB = realpathSync(targetB);
	assert.equal(realpathSync(git(nestedTarget, "rev-parse", "--show-toplevel")), canonicalB, "B/nested must canonicalize to B before native lifecycle routing");
	const isolatedHome = join(sessionA, "home");
	mkdirSync(isolatedHome);
	const environment = reviewEnvironment(isolatedHome);
	assert.ok(DEV_BINARY, "GENTLE_AI_DEV_BINARY is required for this devtest");
	assert.ok(RELAY_DEV_BINARY, "GENTLE_PI_GENTLE_AI_DEV_BINARY is required for this devtest");
	assert.equal(realpathSync(RELAY_DEV_BINARY!), realpathSync(DEV_BINARY!), "the devtest and production override must name the same candidate");
	assert.equal(realpathSync(resolveGentleAiBinary()), realpathSync(RELAY_DEV_BINARY!), "production binary resolution must select the candidate realpath");
	enableGlobalReview(RELAY_DEV_BINARY!, sessionA, canonicalB, environment);
	const inspected = await crossRepositoryController(RELAY_DEV_BINARY!, sessionA, environment).execute(
		"inspect-target-b-from-session-a",
		{ operation: "inspect", workspaceRoot: nestedTarget },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	assert.equal(record(inspected.details, "cross-repository controller result").workspace_root, canonicalB, "the controller must canonicalize B/nested to B while A remains the session cwd");

	const initial = candidateStatus(RELAY_DEV_BINARY!, sessionA, canonicalB, environment);
	assert.equal(initial.nextTransition?.kind, "collect", "selectorless Pi STATUS must require an intended-untracked declaration for B");
	assert.equal(initial.nextTransition?.reasonCode, "intended_untracked_selection_required");
	const selection = initial.nextTransition?.collect?.inputs.find((input) => input.name === "intended_untracked_selection");
	assert.ok(selection, "selectorless Pi STATUS must publish the untracked selection input");
	const inventory = selection!.arguments.find((argument) => argument.name === "expected_untracked_inventory")?.value;
	const eligible = selection!.arguments.find((argument) => argument.name === "eligible_paths_json")?.value;
	assert.equal(typeof inventory, "string");
	assert.ok(typeof eligible === "string" && JSON.parse(eligible).includes("selected.txt") && JSON.parse(eligible).includes("excluded.txt"), "native inventory must name both B untracked controls");
	const selectedStatus = candidateStatus(RELAY_DEV_BINARY!, sessionA, canonicalB, environment, undefined, ["--untracked-scope=select", `--expected-untracked-inventory=${inventory}`, "--intended-untracked=selected.txt"]);
	assert.equal(selectedStatus.nextTransition?.kind, "execute", "selected Pi STATUS must offer native START for B");
	const execute = selectedStatus.nextTransition?.execute;
	assert.ok(execute, "selected Pi STATUS must render a START execution");
	assert.equal(execute!.operation, "review.start");
	assert.equal(execute!.command.startsWith("gentle-ai review start "), true);
	assert.ok(execute!.arguments.some((argument) => argument.token === `--cwd=${canonicalB}`), "rendered START must canonically target B, not A or B/nested");
	assert.ok(execute!.arguments.some((argument) => argument.token === "--intended-untracked=selected.txt"), "rendered START must retain B's selected untracked path");
	assert.equal(execute!.arguments.some((argument) => argument.token === "--intended-untracked=excluded.txt"), false, "rendered START must exclude B's unselected control");

	const consent = decodeReviewConsentV3(candidateJson(RELAY_DEV_BINARY!, sessionA,
		["review", "start", ...execute!.arguments.map(argument => stringValue(argument.token, "provider START token"))], environment), "pi");
	const answered = await devNativeCli(RELAY_DEV_BINARY!, environment, []).answerConsent({ cwd: canonicalB, consent, answer: "granted" });
	assert.equal(answered.kind, "started");
	if (answered.kind !== "started") assert.fail("synthetic fixture consent must start its review");
	assert.equal(answered.start.action, "created");
	const lineage = answered.start.lineageId;

	const collecting = candidateStatus(RELAY_DEV_BINARY!, sessionA, canonicalB, environment, lineage);
	const slots = reviewHostRelaySlots(collecting.nextTransition?.collect?.inputs ?? []);
	assert.ok(slots.length > 0, `real Pi-bound STATUS must offer at least one materialize relay slot: ${JSON.stringify(collecting.raw)}`);
	const slot = slots[0]!;
	const slotInput = collecting.nextTransition?.collect?.inputs.find((input) => input.artifactSubject?.subjectHash === slot.subjectHash);
	const expectedPaths = slotInput?.changedPathManifest?.map((entry) => entry.path) ?? collecting.projection.paths;
	assert.ok(expectedPaths.includes("selected.txt"), "the selected untracked file must reach the immutable reviewer manifest");
	assert.equal(expectedPaths.includes("excluded.txt"), false, "the unselected B control must stay out of the reviewer manifest");
	assert.ok(slot.submission, "the real Pi slot must include Go's provider-owned submission form");
	assert.ok(slot.subjectHash, "the real Pi slot must include its artifact subject hash");

	// gentle-pi#311 P4: the reviewer completion runs in-process — a fake
	// registry replaces the fake `pi` binary this devtest used to spawn for
	// the lens capture. There is no child process and no scratch sandbox to
	// isolate or clean up for this leg any more.
	const reviewer = fauxReviewerFor((subjectHash) => JSON.stringify({
		subject_hash: subjectHash,
		inspection: { status: "completed", paths: expectedPaths },
		findings: [],
		evidence: ["inspected every frozen candidate path"],
	}));
	reviewer.enqueue();
	const relay = await runReviewHostRelaySlot({
		captureArgumentTokens: slot.captureArgumentTokens,
		submission: slot.submission,
		targetCwd: canonicalB,
		environment,
		reviewerRegistry: reviewer.registry,
		selection: reviewer.selection,
		routingKey: reviewer.routingKey,
		gentleAiTimeoutMs: 30_000,
		piTimeoutMs: 30_000,
	});
	assert.ok(relay.promptByteLength > 0);
	assert.ok(relay.resultByteLength > 0);
	assert.equal(record(JSON.parse(relay.submission) as unknown, "capture submission").admission_decision, "completed");

	assert.equal(reviewer.calls.length, 1, "the in-process reviewer must complete exactly once");
	assert.equal(reviewer.calls[0]!.subjectHash, slot.subjectHash, "the reviewer completion must receive the real frozen binding's subject hash");

	const advanced = candidateStatus(RELAY_DEV_BINARY!, sessionA, canonicalB, environment, lineage);
	const reoffered = reviewHostRelaySlots(advanced.nextTransition?.collect?.inputs ?? []).some((candidate) =>
		candidate.subjectHash === slot.subjectHash
			&& JSON.stringify(candidate.captureArgumentTokens) === JSON.stringify(slot.captureArgumentTokens),
	);
	assert.equal(reoffered, false, "the captured Pi slot must advance and never be reoffered");
	assert.equal(advanced.authority?.state, "reviewing", "this devtest must not finalize, approve, or burn the review");
	assert.equal("receipt" in advanced, false, "last-event STATUS no longer exposes receipt state");
	t.diagnostic(`captured Pi slot: lineage=${lineage}; subject_hash=${slot.subjectHash}; admission=completed; reoffered=false; authority=${advanced.authority?.state}`);

	const sessionStatus = candidateStatus(RELAY_DEV_BINARY!, sessionA, sessionA, environment);
	assert.equal(sessionStatus.authority, undefined, "A must remain without B's review authority");
	assert.notEqual(sessionStatus.targetIdentity, advanced.targetIdentity, "A must remain unrelated to B's candidate binding");
});

test("dev-binary: committed-range START preserves selected untracked content without dirty tracked noise", { skip: !RUNNABLE }, async (t) => {
	const cwd = repository(t, "gentle-pi-committed-selected-");
	const home = mkdtempSync(join(tmpdir(), "gentle-pi-committed-selected-home-"));
	t.after(() => { rmSync(home, { recursive: true, force: true }); });
	const environment = { ...reviewEnvironment(home), GENTLE_PI_CONFIG_HOME: join(home, "config"), GENTLE_PI_AGENT_HOME: join(home, "agent"), PI_CODING_AGENT_DIR: join(home, "agent") };
	const binary = RELAY_DEV_BINARY!;
	const baseRef = git(cwd, "rev-parse", "HEAD");
	writeFileSync(join(cwd, "app.ts"), "export const value = 2;\n");
	git(cwd, "add", "app.ts");
	git(cwd, "commit", "-qm", "committed candidate");
	writeFileSync(join(cwd, "app.ts"), "staged noise\n");
	git(cwd, "add", "app.ts");
	writeFileSync(join(cwd, "app.ts"), "unstaged noise\n");
	writeFileSync(join(cwd, "selected.txt"), "selected\n");
	writeFileSync(join(cwd, "excluded.txt"), "excluded\n");
	const before = { status: git(cwd, "status", "--porcelain=v1"), tree: git(cwd, "write-tree"), content: readFileSync(join(cwd, "app.ts"), "utf8") };
	enableGlobalReview(binary, cwd, cwd, environment);
	const calls: NativeProcessCall[] = [];
	const native = devNativeCli(binary, environment, calls);
	const controller = controllerForNative(native), context = sessionContext(cwd);
	const selector = { baseRef, committedOnly: true };
	const inspected = record((await controller.execute("selected-range-inspect", { operation: "inspect", untrackedScope: "select", intendedUntracked: ["selected.txt"], input: JSON.stringify(selector) }, undefined, undefined, context)).details, "selected inspect");
	assert.equal(inspected.status, "ready");
	const started = record((await controller.execute("selected-range-start", { operation: "start", input: JSON.stringify({ mode: "ordinary", ...selector }) }, undefined, undefined, context)).details, "selected start");
	assert.ok(calls.some(call => call.arguments[0] === "review" && call.arguments[1] === "start"), "real native START must run after the candidate identity check");
	assert.equal(record(started.result, "selected native START").action, "created");
	const lineage = stringValue(record(started.result, "selected native START").lineage_id, "selected lineage");
	const status = await native.targetStatus({ cwd, agent: "pi", lineageId: lineage, ...selector });
	assert.deepEqual([...status.projection.paths].sort(), ["app.ts", "selected.txt"]);
	assert.deepEqual(status.projection.intendedUntracked, ["selected.txt"]);
	assert.equal(status.authority?.state, "reviewing", "this journey never captures a reviewer or approves/burns authority");
	assert.deepEqual({ status: git(cwd, "status", "--porcelain=v1"), tree: git(cwd, "write-tree"), content: readFileSync(join(cwd, "app.ts"), "utf8") }, before);
});

// gentle-pi#522 / #524: a reviewer whose bytes gentle-ai refuses at admission
// is a proven non-mutation. The real binary states that the lens slot was not
// consumed; the host must relay that refusal and its continuation instead of
// an unknown outcome the contract forbids replaying.
test("dev-binary: a garbage reviewer result is refused at admission as a proven non-mutation and the same slot is reoffered", { skip: !RUNNABLE }, async (t) => {
	const cwd = repository(t, "gentle-pi-relay-refused-");
	const workflowDirectory = join(cwd, ".github", "workflows");
	mkdirSync(workflowDirectory, { recursive: true });
	const workflow = join(workflowDirectory, "relay.yml");
	writeFileSync(workflow, "name: relay\non: push\n");
	git(cwd, "add", ".github/workflows/relay.yml");
	git(cwd, "commit", "-qm", "workflow baseline");
	writeFileSync(workflow, "name: relay\non: push\njobs:\n  relay:\n    runs-on: ubuntu-latest\n");
	const canonical = realpathSync(cwd);
	// The isolated home and the fake reviewer live outside the candidate so
	// the repository stays free of untracked paths and START needs no
	// intended-untracked selection.
	const scratch = mkdtempSync(join(tmpdir(), "gentle-pi-relay-refused-scratch-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const isolatedHome = join(scratch, "home");
	mkdirSync(isolatedHome);
	const environment = reviewEnvironment(isolatedHome);
	assert.ok(RELAY_DEV_BINARY, "GENTLE_PI_GENTLE_AI_DEV_BINARY is required for this devtest");
	enableGlobalReview(RELAY_DEV_BINARY!, cwd, canonical, environment);

	const nativeCalls: NativeProcessCall[] = [];
	const native = devNativeCli(RELAY_DEV_BINARY!, environment, nativeCalls);
	const { controller, capture } = reviewToolsForNative(native);
	const started = record((await controller.execute("refused-start", { operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, undefined, undefined, sessionContext(cwd))).details, "refused granted start");
	const lineage = stringValue(record(started.result, "refused start result").lineage_id, "refused lineage");

	const status = record((await controller.execute("refused-status", { operation: "status", lineageId: lineage }, undefined, undefined, sessionContext(cwd))).details, "refused STATUS");
	const reviewerBinding = collectBindingsFor(status, "review.capture-result")[0];
	assert.ok(reviewerBinding, "current STATUS must publish a reviewer capture binding");
	const subjectHash = collectBindingArgument(reviewerBinding!, "subject-hash");
	// gentle-pi#311 P4: the in-process reviewer completion produces the
	// garbage text directly (no fake `pi` binary); Go's real admission still
	// refuses it exactly as before.
	const reviewer = fauxReviewerFor(() => "not json at all");
	let relayError: unknown;
	t.after(() => __testing.setReviewHostRelayRunnerForTesting());
	__testing.setReviewHostRelayRunnerForTesting(async (request) => {
		reviewer.enqueue();
		try {
			return await runReviewHostRelaySlot({
				...request,
				gentleAiExecutable: RELAY_DEV_BINARY!,
				environment,
				reviewerRegistry: reviewer.registry,
				selection: reviewer.selection,
				routingKey: reviewer.routingKey,
				gentleAiTimeoutMs: 30_000,
				piTimeoutMs: 30_000,
			});
		} catch (error) {
			relayError = error;
			throw error;
		}
	});
	const forecast = record((await capture.execute("refused-forecast", { lineageId: lineage, collectBinding: reviewerBinding }, undefined, undefined, sessionContext(cwd))).details, "refused forecast");
	const captured = forecast.outcome === "reviewer-model-run-forecast"
		? record((await capture.execute("refused-capture", { lineageId: lineage, collectBinding: reviewerBinding, reviewerRunAcknowledged: true }, undefined, undefined, sessionContext(cwd))).details, "refused capture")
		: forecast;

	assert.ok(relayError instanceof ReviewHostRelayError, `the relay must fail with a typed error: ${String(relayError)}`);
	assert.equal(relayError.kind, REVIEW_HOST_RELAY_FAILURE.SUBMISSION_REFUSED);
	assert.equal(relayError.stage, "submit");
	assert.equal(relayError.exitCode, 1);
	assert.equal(relayError.mutationOutcome, "none", "gentle-ai's typed admission refusal proves the slot was not consumed");
	assert.match(relayError.stderr, /reviewer payload contains no complete JSON object/);
	assert.match(relayError.stderr, /\[invalid_request\]/);

	assert.equal(captured.status, "blocked", JSON.stringify(captured));
	assert.equal(captured.outcome, "pi-host-relay-transport-failure");
	const failure = record(captured.failure, "refused capture failure");
	assert.equal(failure.kind, "submission-refused");
	assert.equal(failure.exit_code, 1);
	assert.match(stringValue(failure.stderr, "refused capture stderr"), /\[invalid_request\]/);
	assert.match(stringValue(captured.reason, "refused capture reason"), /no complete JSON object/);
	assert.equal(captured.mutation_performed, false);
	assert.equal(captured.mutation_outcome, "none");
	assert.match(stringValue(captured.next_action, "refused capture next action"), /did not consume the lens slot/);

	const after = await native.targetStatus({ cwd: canonical, agent: "pi", lineageId: lineage });
	assert.equal(after.authority?.state, "reviewing", "the refused submission must leave the lineage reviewing");
	const reoffered = reviewHostRelaySlots(after.nextTransition?.collect?.inputs ?? []).some((slot) => slot.subjectHash === subjectHash);
	assert.equal(reoffered, true, "the unconsumed slot must be reoffered by fresh STATUS");
});

test("dev-binary: Pi returns a terminal single-lens escalation from the real committed candidate capture", { skip: !RUNNABLE }, async (t) => {
	const cwd = repository(t, "gentle-pi-escalation-");
	const home = mkdtempSync(join(tmpdir(), "gentle-pi-escalation-home-"));
	t.after(() => { rmSync(home, { recursive: true, force: true }); __testing.setReviewHostRelayRunnerForTesting(); });
	const environment = { ...reviewEnvironment(home), GENTLE_PI_CONFIG_HOME: join(home, "config"), GENTLE_PI_AGENT_HOME: join(home, "agent") }, binary = RELAY_DEV_BINARY!;
	const baseRef = git(cwd, "rev-parse", "HEAD");
	writeFileSync(join(cwd, "app.ts"), "export const value = 2;\n");
	git(cwd, "add", "app.ts");
	git(cwd, "commit", "-qm", "candidate");
	enableGlobalReview(binary, cwd, cwd, environment);
	const calls: NativeProcessCall[] = [];
	// Model a parent session even when the test runner itself is a child session.
	const { controller, capture, run } = reviewToolsForNative(devNativeCli(binary, environment, calls), { GENTLE_AI_TELEMETRY: "0" });
	const context = sessionContext(cwd), selector = { baseRef, committedOnly: true };
	await controller.execute("escalation-inspect", { operation: "inspect", workspaceRoot: cwd }, undefined, undefined, context);
	const started = record((await controller.execute("escalation-start", { operation: "start", workspaceRoot: cwd, input: JSON.stringify({ mode: "ordinary", ...selector }) }, undefined, undefined, context)).details, "escalation start");
	const lineage = stringValue(record(started.result, "escalation start result").lineage_id, "escalation lineage");
	const statusParameters = { operation: "status", lineageId: lineage, workspaceRoot: cwd, input: JSON.stringify(selector) };
	const before = record((await controller.execute("escalation-status", statusParameters, undefined, undefined, context)).details, "escalation status");
	assert.equal(record(record(before.result, "initial status").projection, "committed projection").kind, "base-diff");
	const binding = collectBindingFor(before, "review.capture-result");
	const reviewer = fauxReviewerFor((subjectHash) => JSON.stringify({
		subject_hash: subjectHash,
		inspection: { status: "completed", paths: ["app.ts"] },
		findings: [{ id: "R3-001", location: "app.ts:1", severity: "CRITICAL", claim: "synthetic severe finding with unknown causal origin", proof_refs: ["app.ts:1"], evidence_class: "deterministic", causal_disposition: "unknown" }],
		evidence: ["inspected the frozen committed candidate"],
	}));
	__testing.setReviewHostRelayRunnerForTesting(async (request) => {
		reviewer.enqueue();
		return await runReviewHostRelaySlot({ ...request, gentleAiExecutable: binary, environment, reviewerRegistry: reviewer.registry, selection: reviewer.selection, routingKey: reviewer.routingKey });
	});
	const parameters = { lineageId: lineage, workspaceRoot: cwd, collectBinding: binding };
	const forecast = record((await capture.execute("escalation-forecast", parameters, undefined, undefined, context)).details, "escalation forecast");
	assert.equal(forecast.outcome, "reviewer-model-run-forecast");
	assert.equal(record(forecast.cost_forecast, "escalation forecast cost").model_runs, 1);
	assert.equal(reviewer.calls.length, 0);
	const offset = calls.length;
	const result = record((await capture.execute("escalation-capture", { ...parameters, reviewerRunAcknowledged: true }, undefined, undefined, context)).details, "escalation capture");
	assert.equal(result.status, "closed", JSON.stringify(result));
	assert.equal(result.state, "escalated");
	const closure = record(result.closure, "escalation closure");
	const escalation = record(closure.escalation, "captured escalation");
	assert.equal(escalation.cause, "unknown_causality");
	assert.deepEqual(escalation.finding_ids, ["R3-001"]);
	const emitted = candidateStatus(binary, cwd, cwd, environment, lineage, ["--base-ref", baseRef, "--committed-only"]);
	assert.deepEqual(escalation, emitted.raw.escalation, "preserve all native evidence, including optional findings");
	if (emitted.escalation?.findings !== undefined) {
		assert.deepEqual(emitted.escalation.findings.map(({ id, claim }) => ({ id, claim })), [{ id: "R3-001", claim: "synthetic severe finding with unknown causal origin" }]);
	}
	assert.equal(closure.acknowledgement, undefined);
	assert.equal(result.next_action, undefined);
	assert.equal(reviewer.calls.length, 1);
	assert.equal(calls.slice(offset).filter((call) => call.arguments[1] === "status").length, 1, "capture closes without a post-success reconciliation");
	const after = record((await controller.execute("escalation-terminal-status", statusParameters, undefined, undefined, context)).details, "terminal status");
	const nativeStatus = record(after.result, "terminal native status");
	assert.equal(record(nativeStatus.authority, "terminal authority").state, "escalated");
	assert.equal(record(nativeStatus.authority, "terminal authority").revision, closure.store_revision);
	assert.equal(record(nativeStatus.next_transition, "terminal transition").reason_code, "native_stop_required");
	assert.deepEqual(nativeStatus.escalation, closure.escalation);

	// Only a real edit at the reported location can make the predecessor offer START.
	writeFileSync(join(cwd, "app.ts"), "export const value = 3;\n");
	git(cwd, "commit", "-qam", "fix reported value at app.ts:1");
	const offer = candidateStatus(binary, cwd, cwd, environment, lineage, ["--base-ref", baseRef, "--committed-only"]);
	assert.notEqual(offer.targetIdentity, nativeStatus.target_identity);
	assert.equal(offer.nextTransition?.kind, "execute", JSON.stringify(offer.nextTransition));
	const execute = offer.nextTransition?.execute;
	assert.ok(execute && execute.operation === "review.start");
	const successor = stringValue(execute.binding.lineageId, "offered successor");
	assert.notEqual(successor, lineage);
	assert.equal(execute.binding.targetIdentity, offer.targetIdentity);
	const clean = fauxReviewerFor(subjectHash => JSON.stringify({
		subject_hash: subjectHash, inspection: { status: "completed", paths: ["app.ts"] },
		findings: [], evidence: ["app.ts:1 contains the corrected value"],
	}));
	__testing.setReviewHostRelayRunnerForTesting(async request => {
		clean.enqueue();
		return await runReviewHostRelaySlot({ ...request, gentleAiExecutable: binary, environment, reviewerRegistry: clean.registry, selection: clean.selection, routingKey: clean.routingKey });
	});
	assert.ok(run, "the parent coordinator must be registered");
	const resumedAt = calls.length;
	const resumed = record((await run.execute("escalation-resume", { workspaceRoot: cwd, lineageId: lineage, ...selector }, undefined, undefined, context)).details, "successor run");
	const journey = calls.slice(resumedAt).filter(call => call.arguments[0] === "review");
	const starts = journey.filter(call => call.arguments[1] === "start");
	assert.deepEqual(starts.map(call => call.arguments), [["review", "start", ...execute.arguments.map(arg => arg.token)]], JSON.stringify(resumed).slice(0, 1000));
	const created = decodeReviewStartV4(JSON.parse(stringValue(starts[0]!.stdout, "successor START response")));
	assert.equal(created.lineageId, successor);
	assert.equal(created.nextTransition?.execute?.operation, "review.status");
	const bound = journey.slice(journey.indexOf(starts[0]!) + 1).find(call => call.arguments[1] === "status");
	assert.ok(bound);
	assert.equal(bound.arguments[bound.arguments.indexOf("--lineage") + 1], successor);
	const reviewing = decodeReviewStatusV3(JSON.parse(stringValue(bound.stdout, "successor STATUS response")));
	assert.equal(reviewing.authority?.lineageId, successor);
	assert.equal(reviewing.targetIdentity, offer.targetIdentity);
	assert.equal(reviewing.authority?.state, "reviewing");
	assert.ok(journey.every(call => ["mode", "status", "start", "acknowledge-approved"].includes(call.arguments[1]!)), JSON.stringify(journey.map(call => call.arguments[1])));
	assert.equal(resumed.lineage_id, successor);
	assert.equal(resumed.outcome, "closed", JSON.stringify(resumed).slice(0, 1000));
	assert.equal(clean.calls.length, 1);
});

// gentle-pi#998: real admitted validator rejection must survive Pi's closure decoder.
test("dev-binary: Pi preserves targeted-validator rejection evidence in an escalated correction closure", { skip: !RUNNABLE }, async (t) => {
	const cwd = repository(t, "gentle-pi-validator-rejection-");
	const home = mkdtempSync(join(tmpdir(), "gentle-pi-validator-rejection-home-"));
	t.after(() => { rmSync(home, { recursive: true, force: true }); __testing.setReviewHostRelayRunnerForTesting(); });
	const environment = { ...reviewEnvironment(home), GENTLE_PI_CONFIG_HOME: join(home, "config"), GENTLE_PI_AGENT_HOME: join(home, "agent"), PI_CODING_AGENT_DIR: join(home, "agent") };
	const binary = RELAY_DEV_BINARY!;
	assert.equal(realpathSync(binary), realpathSync(DEV_BINARY!));
	// Four original changed lines provide the two-line bounded correction below.
	const baseRef = git(cwd, "rev-parse", "HEAD");
	const selector = { baseRef, committedOnly: true };
	const featureSuffix = "// feature fixture A\n// feature fixture B\n";
	const committedCandidate = (value: number) => {
		writeFileSync(join(cwd, "app.ts"), `export const value = ${value};\n` + featureSuffix);
		git(cwd, "add", "app.ts");
		git(cwd, "commit", "-qm", `candidate ${value}`);
	};
	committedCandidate(2);
	enableGlobalReview(binary, cwd, cwd, environment);
	const calls: NativeProcessCall[] = [];
	const { controller, capture } = reviewToolsForNative(devNativeCli(binary, environment, calls));
	const context = sessionContext(cwd);
	const control = async (id: string, params: unknown) => record((await controller.execute(id, params, undefined, undefined, context)).details, id);
	await control("rejection-inspect", { operation: "inspect", workspaceRoot: cwd, input: JSON.stringify(selector) });
	const started = await control("rejection-start", { operation: "start", workspaceRoot: cwd, input: JSON.stringify({ mode: "ordinary", ...selector }) });
	const lineage = stringValue(record(started.result, "rejection start result").lineage_id, "rejection lineage");
	const statusParameters = { operation: "status", workspaceRoot: cwd, lineageId: lineage, input: JSON.stringify(selector) };
	const reviewer = fauxReviewerFor((subjectHash) => JSON.stringify({
		subject_hash: subjectHash,
		inspection: { status: "completed", paths: ["app.ts"] },
		findings: [{ id: "R3-001", location: "app.ts:1", severity: "BLOCKER", claim: "value must be corrected", proof_refs: ["app.ts:1"], evidence_class: "deterministic", causal_disposition: "introduced" }],
		evidence: ["inspected the frozen candidate"],
	}));
	let validator: ReturnType<typeof fauxReviewerFor> | undefined;
	const refuter = corroboratingRefuterFixture();
	let emittedClosure: Record<string, unknown> | undefined;
	const relayRoles: string[] = [];
	__testing.setReviewHostRelayRunnerForTesting(async (request) => {
		assert.equal(request.targetCwd, cwd);
		const selected = request.routingKey === "review-validator" ? validator : request.routingKey === "review-refuter" ? refuter : reviewer;
		assert.ok(selected, "validator fixture must be bound before capture");
		relayRoles.push(request.routingKey!);
		selected.enqueue();
		const relay = await runReviewHostRelaySlot({ ...request, gentleAiExecutable: binary, environment, reviewerRegistry: selected.registry, selection: selected.selection, routingKey: request.routingKey });
		if (request.routingKey === "review-validator") emittedClosure = record(JSON.parse(relay.submission) as unknown, "native rejection submission");
		return relay;
	});
	const captureRole = async (id: string, binding: string) => {
		const params = { lineageId: lineage, workspaceRoot: cwd, collectBinding: binding };
		const modelCalls = reviewer.calls.length + refuter.calls.length + (validator?.calls.length ?? 0), roleCalls = relayRoles.length;
		const forecast = record((await capture.execute(`${id}-forecast`, params, undefined, undefined, context)).details, "rejection forecast");
		assert.equal(forecast.outcome, "reviewer-model-run-forecast");
		assert.equal(reviewer.calls.length + refuter.calls.length + (validator?.calls.length ?? 0), modelCalls, "no model call before acknowledgement");
		assert.equal(relayRoles.length, roleCalls, "no role replay before acknowledgement");
		const result = record((await capture.execute(id, { ...params, reviewerRunAcknowledged: true }, undefined, undefined, context)).details, id);
		assert.equal(reviewer.calls.length + refuter.calls.length + (validator?.calls.length ?? 0), modelCalls + 1);
		return result;
	};
	let correctionOpened = false;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const status = await control(`rejection-reviewer-status-${attempt}`, statusParameters);
		const binding = collectBindingsFor(status, "review.capture-result")[0];
		if (!binding) break;
		const result = await captureRole(`rejection-reviewer-${attempt}`, binding);
		assert.ok(["captured", "closed"].includes(stringValue(result.status, "reviewer capture status")));
		if (result.closure !== undefined) {
			assert.equal(record(result.closure, "reviewer closure").state, "correction_required");
			correctionOpened = true;
			break;
		}
	}
	if (!correctionOpened) {
		const status = await control("rejection-refuter-status", statusParameters);
		const result = await captureRole("rejection-refuter", collectBindingFor(status, "review.capture-refuter"));
		assert.equal(record(result.closure, "refuter closure").state, "correction_required");
		correctionOpened = true;
	}
	assert.equal(correctionOpened, true, "real admitted findings must open correction");
	const correctionStatus = await control("rejection-correction-status", statusParameters);
	const correctionBinding = collectBindingFor(correctionStatus, "review.capture-correction-plan");
	const plan = record((await capture.execute("rejection-plan", { lineageId: lineage, workspaceRoot: cwd, collectBinding: correctionBinding, correctionLines: 2 }, undefined, undefined, context)).details, "correction plan");
	assert.equal(record(plan.closure, "correction plan closure").state, "correction_required");
	committedCandidate(3);
	const validationStatus = await control("rejection-validation-status", statusParameters);
	const binding = collectBindingFor(validationStatus, "review.capture-validation");
	const request = record(parsedCollectBinding(binding).validationRequest, "native validation request");
	const requestHash = collectBindingArgument(binding, "request-hash"), target = collectBindingArgument(binding, "target");
	assert.equal(request.requestHash, requestHash);
	assert.equal(request.correctionTargetIdentity, target);
	assert.deepEqual(request.correctionPaths, ["app.ts"]);
	const proof = {
		targeted_validation_request_hash: requestHash,
		correction_target_identity: target,
		original_criteria: { passed: true, evidence: ["value correction satisfies original criteria"] },
		correction_regression: { passed: false, evidence: ["corrected value breaks the consumer"], regressions: [{ id: "REG-001", location: "app.ts:1", claim: "value 3 breaks the consumer", proof_refs: ["app.ts:1", "focused regression check"] }] },
		follow_ups: [{ observation: "consumer expectation needs investigation", proof_refs: ["app.ts:1"] }],
	};
	validator = fauxReviewerFor(() => JSON.stringify(proof));
	const result = await captureRole("rejection-validation", binding);
	assert.ok(emittedClosure, "real native submission must emit a closure");
	t.diagnostic(`native rejection closure: ${JSON.stringify(emittedClosure)}`);
	assert.equal(emittedClosure.operation, "review/capture-validation");
	assert.equal(emittedClosure.state, "escalated");
	assert.equal(emittedClosure.acknowledgement, undefined);
	const escalation = record(emittedClosure.escalation, "native rejection escalation");
	assert.equal(escalation.cause, "targeted_validator_rejected");
	assert.deepEqual(emittedClosure.targeted_validator_evidence, proof);
	const terminal = candidateStatus(binary, cwd, cwd, environment, lineage, ["--base-ref", baseRef, "--committed-only"]).raw;
	assert.equal(record(terminal.authority, "terminal authority").state, "escalated");
	assert.equal(record(terminal.authority, "terminal authority").revision, emittedClosure.store_revision);
	assert.equal(record(terminal.next_transition, "terminal transition").kind, "stop");
	assert.equal(record(terminal.next_transition, "terminal transition").reason_code, "native_stop_required");
	assert.deepEqual(terminal.escalation, escalation);
	assert.equal(validator.calls.length, 1);
	assert.ok(validator.calls[0]!.promptText.includes(requestHash));
	assert.equal(result.status, "closed", JSON.stringify(result));
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal(result.state, "escalated");
	const closure = record(result.closure, "Pi rejection closure");
	assert.equal(closure.operation, "review/capture-validation");
	assert.equal(closure.lineage_id, lineage);
	assert.equal(closure.store_revision, emittedClosure.store_revision);
	assert.deepEqual(closure.escalation, escalation);
	assert.deepEqual(closure.targeted_validator_evidence, proof, "Pi must preserve all native proof fields and hash bindings");
	assert.equal(closure.acknowledgement, undefined);
	assert.equal(result.next_action, undefined);
	assert.equal(calls.some((call) => call.arguments[1] === "capture-validation"), false, "validation must use the registered host relay");

	await t.test("#6221 bound committed selection preserves the rejected predecessor and exposes native recovery", async () => {
		const offset = calls.length;
		writeFileSync(join(cwd, "scratch.txt"), "unrelated scratch\n");
		committedCandidate(4);
		const legacy = record(candidateJson(binary, cwd, ["review", "status", "--cwd", cwd, "--contract", "gentle-ai.review-integration/v2", "--agent", "pi", "--next-transition", "--lineage", lineage, "--base-ref", baseRef, "--committed-only"], gentleAiProcessEnvironment(environment)), "old host STATUS");
		assert.equal(legacy.schema, "gentle-ai.review-integration.status/v9");
		assert.doesNotThrow(() => decodeReviewStatusV3(legacy), "unnegotiated Pi STATUS must remain readable");
		const collect = record(record(legacy.next_transition, "old host transition").collect, "legacy collect");
		const submission = record(record((collect.inputs as unknown[])[0], "legacy input").submission, "legacy submission");
		assert.deepEqual(submission.argument_tokens, ["--contract=gentle-ai.review-integration/v2", "--next-transition=true", "--agent=pi", `--base-ref=${record(legacy.projection, "legacy projection").base_tree}`, "--committed-only=true", "--intended-untracked-selection={{value}}"]);
		assert.deepEqual(legacy.authority, terminal.authority);
		const offered = await control("bound-offer", statusParameters);
		const binding = stringValue(offered.selectionBinding, JSON.stringify(offered));
		const selection = { operation: "select-intended-untracked", workspaceRoot: cwd, selectionBinding: binding, intendedUntracked: [] };
		const refuse = async (id: string, selectionBinding: string, reason: string) => {
			const from = calls.length;
			const result = await control(id, { ...selection, selectionBinding });
			assert.equal(result.outcome, "intended-untracked-selection-binding-rejected", JSON.stringify(result));
			assert.equal(result.reason, reason);
			assert.equal(result.mutation_performed, false);
			assert.equal(result.mutation_outcome, "none");
			assert.ok(!calls.slice(from).some(call => call.arguments.some(token => token.startsWith("--intended-untracked-selection="))));
		};
		await refuse("tampered-selection", binding.replaceAll("scratch.txt", "tampered.txt"), "binding-mismatch");
		committedCandidate(5);
		await refuse("stale-selection", binding, "status-field-mismatch");
		const current = await control("bound-current-offer", statusParameters);
		const currentBinding = stringValue(current.selectionBinding, JSON.stringify(current));
		const descriptor = record(parsedCollectBinding(currentBinding).submission, "bound submission descriptor");
		const value = JSON.stringify({ schema: "gentle-ai.review-intended-untracked-selection/v1", untracked_scope: "exclude", expected_untracked_inventory: collectBindingArgument(currentBinding, "expected_untracked_inventory"), intended_untracked: [] });
		const submittedFrom = calls.length;
		const resolved = await control("bound-selection", { ...selection, selectionBinding: currentBinding });
		const [reread, submitted] = calls.slice(submittedFrom);
		assert.equal(calls.length - submittedFrom, 2, "one scoped re-read and one submission");
		assert.deepEqual(reread!.arguments, calls[submittedFrom - 1]!.arguments);
		assert.equal(reread!.boundSelectionContract, "gentle-ai.review-bound-selection/v1");
		assert.equal(submitted!.boundSelectionContract, undefined);
		assert.ok(calls.filter(call => call.boundSelectionContract !== undefined).every(call => call.arguments[1] === "status" && call.arguments.includes("--lineage")));
		assert.deepEqual(submitted!.arguments, ["review", "status", "--cwd", cwd, ...(descriptor.argumentTokens as string[]).map(token => token.replace("{{value}}", value))]);
		assert.deepEqual(resolved.result, JSON.parse(submitted!.stdout!));
		assert.equal(resolved.operation, selection.operation);
		assert.equal(resolved.provider_action, "recover", JSON.stringify(resolved));
		const nativeStatus = record(resolved.result, "bound selection native STATUS");
		assert.deepEqual(nativeStatus.authority, terminal.authority);
		assert.deepEqual(record(nativeStatus.projection, "bound projection").paths, ["app.ts"]);
		const transition = record(nativeStatus.next_transition, "bound recovery transition");
		assert.equal(transition.kind, "execute");
		const execute = record(transition.execute, "bound recovery execution");
		assert.equal(execute.operation, "review.recover");
		assert.deepEqual(record(execute.binding, "bound recovery authority"), { lineage_id: lineage, revision: closure.store_revision, target_identity: nativeStatus.target_identity });
		const after = calls.slice(offset);
		assert.ok(after.every(call => call.arguments[1] === "status"), JSON.stringify(after.map(call => call.arguments.slice(0, 2))));
		assert.equal(after.filter(call => call.arguments.some(token => token.startsWith("--intended-untracked-selection="))).length, 1);
	});
});

// This completes the same organic A -> B path through correction evidence,
// host-mediated targeted validation, and terminal approval. The only
// reviewers are the fixed faux registries below; no real model, provider, or
// profile is selected.
test("dev-binary: Pi controller keeps an explicit B root and selected-untracked binding through host-mediated validation approval", { skip: !RUNNABLE }, async (t) => {
	const sessionA = repository(t, "gentle-pi-combined-session-a-");
	const targetB = repository(t, "gentle-pi-combined-target-b-");
	const nestedTarget = join(targetB, "nested", "target");
	mkdirSync(nestedTarget, { recursive: true });
	const workflowDirectory = join(targetB, ".github", "workflows");
	mkdirSync(workflowDirectory, { recursive: true });
	const workflow = join(workflowDirectory, "relay.yml");
	writeFileSync(workflow, "name: relay\non: push\n");
	git(targetB, "add", ".github/workflows/relay.yml");
	git(targetB, "commit", "-qm", "workflow baseline");
	writeFileSync(workflow, "name: relay\non: push\njobs:\n  relay:\n    runs-on: ubuntu-latest\n");
	writeFileSync(join(targetB, "selected.txt"), "selected relay input\n");
	writeFileSync(join(targetB, "excluded.txt"), "excluded relay input\n");

	const canonicalB = realpathSync(targetB);
	assert.equal(realpathSync(git(nestedTarget, "rev-parse", "--show-toplevel")), canonicalB, "B/nested must canonicalize to B before controller routing");
	// --git-common-dir answers relative to the repository it was asked about, so
	// resolving it against the process cwd compared the active project with
	// itself: the assertion held in a linked worktree and failed in a primary
	// checkout, and in neither case measured what it names. lib/review-candidate-view.ts
	// resolves it against the repository root, which is the convention here too.
	const activeProjectCommonDir = realpathSync(resolve(process.cwd(), git(process.cwd(), "rev-parse", "--git-common-dir")));
	const sandboxCommonDir = realpathSync(resolve(canonicalB, git(canonicalB, "rev-parse", "--git-common-dir")));
	assert.notEqual(sandboxCommonDir, activeProjectCommonDir, "the B sandbox must not share the active project's Git common directory");
	const isolatedHome = join(sessionA, "home");
	mkdirSync(isolatedHome);
	const environment = reviewEnvironment(isolatedHome);
	assert.ok(RELAY_DEV_BINARY, "GENTLE_PI_GENTLE_AI_DEV_BINARY is required for this devtest");
	// Establish this fixture's starting mode instead of assuming a native release default.
	candidateJson(RELAY_DEV_BINARY!, sessionA, ["review", "mode", "disable", "--scope", "global", "--cwd", canonicalB, "--json"], environment);
	const isolatedModeBefore = record(candidateJson(RELAY_DEV_BINARY!, sessionA, ["review", "mode", "status", "--cwd", canonicalB, "--json"], environment), "isolated mode before setup");
	assert.equal(record(isolatedModeBefore.status, "isolated mode before setup status").effective, "off", "the sandbox must start with its own RDD mode disabled");
	enableGlobalReview(RELAY_DEV_BINARY!, sessionA, canonicalB, environment);
	const isolatedModeAfterSetup = candidateJson(RELAY_DEV_BINARY!, sessionA, ["review", "mode", "status", "--cwd", canonicalB, "--json"], environment);

	const initial = candidateStatus(RELAY_DEV_BINARY!, sessionA, canonicalB, environment);
	const selectionInput = initial.nextTransition?.collect?.inputs.find((input) => input.name === "intended_untracked_selection");
	assert.ok(selectionInput, "B STATUS must publish its explicit intended-untracked selection input");
	const inventory = selectionInput!.arguments.find((argument) => argument.name === "expected_untracked_inventory")?.value;
	assert.equal(typeof inventory, "string");
	const selection = {
		untrackedScope: "select" as const,
		expectedUntrackedInventory: inventory!,
		intendedUntracked: ["selected.txt"],
	};
	const selectionTokens = [
		"--untracked-scope=select",
		`--expected-untracked-inventory=${selection.expectedUntrackedInventory}`,
		"--intended-untracked=selected.txt",
	];

	const nativeCalls: NativeProcessCall[] = [];
	const native = devNativeCli(RELAY_DEV_BINARY!, environment, nativeCalls);
	const { controller, capture } = reviewToolsForNative(native);
	const inspected = await controller.execute(
		"combined-inspect-target-b",
		{ operation: "inspect", workspaceRoot: nestedTarget },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	assert.equal(record(inspected.details, "combined inspect").workspace_root, canonicalB, "the A-session controller must expose B's canonical root");

	const selectionBoundCallOffset = nativeCalls.length;
	const started = await controller.execute(
		"combined-start-target-b",
		{ operation: "start", workspaceRoot: nestedTarget, input: JSON.stringify({ mode: "ordinary", ...selection }) },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	const startedDetails = record(started.details, "combined granted start");
	assert.equal(startedDetails.workspace_root, canonicalB);
	const lineage = stringValue(record(startedDetails.result, "combined start result").lineage_id, "combined lineage");

	const reviewerFindings = [{
		location: "selected.txt:1",
		severity: "BLOCKER",
		claim: "the selected relay input must be corrected before delivery",
		proof_refs: ["selected.txt:1"],
		evidence_class: "deterministic",
		causal_disposition: "introduced",
	}];
	// gentle-pi#311 P4 / P3: the lens reviewer capture runs in-process through
	// a fake registry. gentle-ai's v9 contract makes the targeted-validator
	// role host-mediated too (there is no Go-owned pi subprocess left to fake
	// on PATH for it), so it reaches the SAME relay seam below through its own
	// faux reviewer, armed once its request-hash and target identity are
	// known further down.
	const reviewer = fauxReviewerFor((subjectHash) => JSON.stringify({
		subject_hash: subjectHash,
		inspection: { status: "completed", paths: [".github/workflows/relay.yml", "selected.txt"] },
		findings: reviewerFindings,
		evidence: ["inspected every frozen candidate path"],
	}));
	let validatorReviewer: ReturnType<typeof fauxReviewerFor> | undefined;
	const refuterReviewer = corroboratingRefuterFixture();
	const relayTargetRoots: string[] = [];
	t.after(() => __testing.setReviewHostRelayRunnerForTesting());
	__testing.setReviewHostRelayRunnerForTesting(async (request) => {
		assert.equal(request.targetCwd, canonicalB, "the host relay must materialize and submit against B");
		relayTargetRoots.push(request.targetCwd!);
		const selected = request.routingKey === "review-validator" ? validatorReviewer
			: request.routingKey === "review-refuter" ? refuterReviewer : reviewer;
		assert.ok(selected, "the synthetic role fixture must be armed before its slot reaches the relay");
		selected.enqueue();
		return await runReviewHostRelaySlot({
			...request,
			gentleAiExecutable: RELAY_DEV_BINARY!,
			environment,
			reviewerRegistry: selected.registry,
			selection: selected.selection,
			routingKey: request.routingKey,
			gentleAiTimeoutMs: 30_000,
			piTimeoutMs: 30_000,
		});
	});

	const reviewerSubjects = new Set<string>();
	let reviewerCaptureCount = 0;
	let correctionOpened = false;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const reviewerStatus = await controller.execute(
			`combined-reviewer-status-${attempt}`,
			{ operation: "status", lineageId: lineage, workspaceRoot: nestedTarget, input: JSON.stringify(selection) },
			undefined,
			undefined,
			sessionContext(sessionA),
		);
		const reviewerStatusDetails = record(reviewerStatus.details, "combined reviewer STATUS");
		const reviewerBindings = collectBindingsFor(reviewerStatusDetails, "review.capture-result");
		if (reviewerBindings.length === 0) break; // Follow the next provider stage below.
		const reviewerBinding = reviewerBindings[0]!;
		assert.equal(reviewerSubjects.has(reviewerBinding), false, "each reviewer capture must use a fresh public STATUS binding");
		reviewerSubjects.add(reviewerBinding);
		const reviewerInput = parsedCollectBinding(reviewerBinding);
		const reviewerPaths = reviewerInput.changedPathManifest;
		const manifestPaths = Array.isArray(reviewerPaths)
			? reviewerPaths.map((entry) => stringValue(record(entry, "reviewer manifest entry").path, "reviewer manifest path"))
			: publicStatusProjectionPaths(reviewerStatusDetails);
		assert.ok(manifestPaths.includes("selected.txt"), "the selected untracked file must remain in every reviewer binding");
		assert.equal(manifestPaths.includes("excluded.txt"), false, "the excluded untracked file must remain outside every reviewer binding");
		assert.ok(publicStatusProjectionPaths(reviewerStatusDetails).includes("selected.txt"), "public STATUS must retain the selected path in B's projection");
		assert.equal(publicStatusProjectionPaths(reviewerStatusDetails).includes("excluded.txt"), false, "public STATUS must retain the excluded path outside B's projection");

		const reviewerCallsBeforeForecast = reviewer.calls.length;
		const reviewerForecast = await capture.execute(
			`combined-reviewer-forecast-${attempt}`,
			{ lineageId: lineage, workspaceRoot: nestedTarget, collectBinding: reviewerBinding },
			undefined,
			undefined,
			sessionContext(sessionA),
		);
		const reviewerForecastDetails = record(reviewerForecast.details, "combined reviewer forecast");
		assert.equal(reviewerForecastDetails.status, "blocked");
		assert.equal(reviewerForecastDetails.outcome, "reviewer-model-run-forecast");
		assert.equal(reviewer.calls.length, reviewerCallsBeforeForecast, "forecast acknowledgement must not launch a reviewer completion");

		const reviewerCapture = await capture.execute(
			`combined-reviewer-capture-${attempt}`,
			{ lineageId: lineage, workspaceRoot: nestedTarget, collectBinding: reviewerBinding, reviewerRunAcknowledged: true },
			undefined,
			undefined,
			sessionContext(sessionA),
		);
		const reviewerCaptureDetails = record(reviewerCapture.details, "combined reviewer capture");
		assert.ok(["captured", "closed"].includes(stringValue(reviewerCaptureDetails.status, "combined reviewer capture status")), "one acknowledged binding must perform exactly one native reviewer capture");
		assert.equal(reviewer.calls.length, reviewerCallsBeforeForecast + 1, "one acknowledged binding must launch exactly one reviewer completion");
		reviewerCaptureCount += 1;
		const closure = reviewerCaptureDetails.closure;
		if (closure !== undefined) {
			const reviewerClosure = record(closure, "reviewer last-event closure");
			assert.equal(reviewerClosure.schema, "gentle-ai.review-last-event-closure/v1");
			assert.equal(reviewerClosure.operation, "review/capture-result");
			assert.equal(reviewerClosure.state, "correction_required", "the deterministic reviewer finding must open correction_required");
			const statusContinuation = record(reviewerClosure.status_continuation, "reviewer status continuation");
			assert.equal(statusContinuation.operation, "review.status", "correction-required closure must carry its provider-owned STATUS re-entry");
			assert.ok(Array.isArray(statusContinuation.arguments), "reviewer status continuation must carry ordered arguments");
			const statusContinuationTokens = statusContinuation.arguments.map((entry) => stringValue(record(entry, "reviewer status continuation argument").token, "reviewer status continuation token"));
			assert.match(statusContinuationTokens[0]!, /^--cwd=/);
			assert.deepEqual(statusContinuationTokens.slice(1), [
				"--contract=gentle-ai.review-integration/v2",
				"--next-transition=true",
				`--lineage=${lineage}`,
				"--agent=pi",
			]);
			correctionOpened = true;
			break;
		}
	}
	if (!correctionOpened) {
		// Captures return directly. A fresh STATUS can require refutation of
		// deterministic severe claims too, before correction is available.
		const status = await controller.execute("combined-refuter-status", { operation: "status", lineageId: lineage, workspaceRoot: nestedTarget, input: JSON.stringify(selection) }, undefined, undefined, sessionContext(sessionA));
		const binding = collectBindingFor(status.details, "review.capture-refuter");
		const parameters = { lineageId: lineage, workspaceRoot: nestedTarget, collectBinding: binding };
		const forecast = record((await capture.execute("combined-refuter-forecast", parameters, undefined, undefined, sessionContext(sessionA))).details, "refuter forecast");
		assert.equal(forecast.outcome, "reviewer-model-run-forecast");
		assert.equal(refuterReviewer.calls.length, 0, "refuter forecast must not launch a completion");
		const result = record((await capture.execute("combined-refuter", { ...parameters, reviewerRunAcknowledged: true }, undefined, undefined, sessionContext(sessionA))).details, "refuter capture");
		assert.equal(refuterReviewer.calls.length, 1);
		assert.equal(record(result.closure, "refuter closure").state, "correction_required");
		correctionOpened = true;
	}
	assert.equal(correctionOpened, true, "the offered reviewer/refuter transitions must open correction_required");
	assert.ok(reviewerCaptureCount > 0);
	assert.equal(relayTargetRoots.length, reviewerCaptureCount + refuterReviewer.calls.length);
	assert.ok(relayTargetRoots.every((root) => root === canonicalB), "every reviewer relay leg must stay bound to B");
	// gentle-pi#311 P4: the reviewer completion runs in-process — there is no
	// subprocess log, argv, or scratch sandbox to assert for this leg any
	// more; `reviewer.calls` is the in-process equivalent record.
	assert.equal(reviewer.calls.length, reviewerCaptureCount);
	for (const call of reviewer.calls) {
		assert.notEqual(call.subjectHash, undefined, "the in-process reviewer must receive one provider-bound subject");
	}

	const correctionStatus = await controller.execute(
		"combined-correction-plan-status",
		{ operation: "status", lineageId: lineage, workspaceRoot: nestedTarget, input: JSON.stringify(selection) },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	const correctionBinding = collectBindingFor(correctionStatus.details, "review.capture-correction-plan");
	const correctionInput = parsedCollectBinding(correctionBinding);
	assert.equal(correctionInput.captureOperation, "review.capture-correction-plan");
	assert.ok(publicStatusProjectionPaths(correctionStatus.details).includes("selected.txt"), "the correction plan STATUS must remain bound to selected.txt");
	assert.equal(publicStatusProjectionPaths(correctionStatus.details).includes("excluded.txt"), false, "the correction plan STATUS must remain outside excluded.txt");
	const correctionPlan = await capture.execute(
		"combined-correction-plan",
		{ lineageId: lineage, workspaceRoot: nestedTarget, collectBinding: correctionBinding, correctionLines: 2 },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	const correctionPlanClosure = record(record(correctionPlan.details, "combined correction plan").closure, "correction plan closure");
	assert.equal(correctionPlanClosure.schema, "gentle-ai.review-last-event-closure/v1");
	assert.equal(correctionPlanClosure.operation, "review.capture-correction-plan");
	assert.equal(correctionPlanClosure.state, "correction_required");
	assert.equal(correctionPlanClosure.correction_lines, 2); // One removed and one added line.
	writeFileSync(join(targetB, "selected.txt"), "selected relay input corrected\n");

	const validationStatus = await controller.execute(
		"combined-targeted-validator-status",
		{ operation: "status", lineageId: lineage, workspaceRoot: nestedTarget, input: JSON.stringify(selection) },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	if (!("collectBindings" in record(validationStatus.details, "combined targeted-validator STATUS"))) {
		t.diagnostic(`targeted-validator raw STATUS: ${nativeCalls.at(-1)?.stdout ?? "unavailable"}`);
	}
	const validatorBinding = collectBindingFor(validationStatus.details, "review.capture-validation");
	const validatorInput = parsedCollectBinding(validatorBinding);
	assert.equal(validatorInput.captureOperation, "review.capture-validation");
	// gentle-pi#311 P3: gentle-ai's v9 contract renders the targeted-validator
	// role host-mediated too, carrying a submission descriptor alongside
	// --materialize=true exactly like a lens capture-result materialize slot.
	const validatorSubmission = record(validatorInput.submission, "host-mediated targeted-validator submission");
	assert.equal(validatorSubmission.operationToken, "capture-validation");
	const validatorSubmissionValues = validatorSubmission.values;
	assert.ok(Array.isArray(validatorSubmissionValues) && validatorSubmissionValues.length === 1, "the targeted-validator submission must bind exactly one artifact value");
	const validatorSubmissionValue = record(validatorSubmissionValues[0], "targeted-validator submission value");
	assert.equal(validatorSubmissionValue.slot, "provider_targeted_validator");
	assert.equal(validatorSubmissionValue.domain, "artifact_path_or_stdin");
	assert.equal(validatorSubmissionValue.schema, "https://gentle-ai.dev/schema/review/validator/v1");
	const validationRequest = record(validatorInput.validationRequest, "targeted-validator validation request");
	const validatorArgumentTokens = collectBindingArgumentTokens(validatorBinding);
	const validatorRequestHash = collectBindingArgument(validatorBinding, "request-hash");
	const validatorTargetIdentity = collectBindingArgument(validatorBinding, "target");
	assert.equal(validationRequest.schema, "gentle-ai.review-targeted-validation-request/v1");
	assert.equal(validationRequest.requestHash, validatorRequestHash, "the public targeted-validator request must retain Go's exact request hash");
	assert.equal(validationRequest.correctionTargetIdentity, validatorTargetIdentity, "the public targeted-validator request must retain Go's correction target");
	assert.deepEqual(validationRequest.correctionPaths, ["selected.txt"], "the public targeted-validator request must retain Go's correction paths");
	assert.equal(typeof validationRequest.policyContent, "string");
	assert.ok(stringValue(validationRequest.policyContent, "targeted-validator policy content").length > 0, "the public targeted-validator request must retain Go's policy content");
	assert.ok(Array.isArray(validationRequest.fixFindings) && validationRequest.fixFindings.length > 0, "the public targeted-validator request must retain Go's findings");
	assert.ok(Array.isArray(validationRequest.fixClassifications) && validationRequest.fixClassifications.length > 0, "the public targeted-validator request must retain Go's classifications");
	assert.ok(validatorArgumentTokens.includes(`--request-hash=${validatorRequestHash}`), "the public targeted-validator vector must retain its request hash");
	assert.ok(validatorArgumentTokens.includes("--agent=pi"), "the public targeted-validator vector must retain the Pi binding");
	assert.ok(validatorArgumentTokens.includes("--materialize=true"), "the public targeted-validator vector must retain the host-mediated materialize binding");
	assert.equal(validatorArgumentTokens.includes("--execute=true"), false, "the v9 host-mediated form must never carry --execute alongside its submission");
	assert.ok(publicStatusProjectionPaths(validationStatus.details).includes("selected.txt"), "the targeted-validator STATUS must remain bound to selected.txt");
	assert.equal(publicStatusProjectionPaths(validationStatus.details).includes("excluded.txt"), false, "the targeted-validator STATUS must remain outside excluded.txt");

	// Arm the targeted-validator faux reviewer now that its request hash and
	// target identity are known; the relay override above dispatches to it by
	// routing key.
	validatorReviewer = fauxReviewerFor((_subjectHash, promptText) => {
		const inputs = promptText.split(/\r?\n/).flatMap(line => {
			try { const value = JSON.parse(line) as Record<string, unknown>; return value?.validation_request === undefined ? [] : [value]; }
			catch { return []; }
		});
		assert.equal(inputs.length, 1);
		const evidence = inputs[0]!.evidence;
		assert.ok(Array.isArray(evidence));
		assert.deepEqual(evidence.map(entry => record(entry, "frozen correction evidence").path), ["selected.txt"]);
		const patch = stringValue(record(evidence[0], "frozen correction evidence").content, "frozen correction patch");
		assert.ok(patch.includes("+selected relay input corrected"));
		assert.ok(patch.includes("-selected relay input"));
		return JSON.stringify({
			targeted_validation_request_hash: validatorRequestHash,
			correction_target_identity: validatorTargetIdentity,
			original_criteria: { passed: true, evidence: ["synthetic fixture: the frozen patch supplies the required corrected line"] },
			correction_regression: { passed: true, evidence: ["synthetic fixture: the frozen patch changes only selected.txt"] },
			follow_ups: [],
		});
	});
	const validatorForecast = await capture.execute(
		"combined-targeted-validator-forecast",
		{ lineageId: lineage, workspaceRoot: nestedTarget, collectBinding: validatorBinding },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	const validatorForecastDetails = record(validatorForecast.details, "combined targeted-validator forecast");
	assert.equal(validatorForecastDetails.status, "blocked");
	assert.equal(validatorForecastDetails.outcome, "reviewer-model-run-forecast");
	assert.equal(validatorReviewer.calls.length, 0, "forecast acknowledgement must not launch a reviewer completion");

	const providerValidation = await capture.execute(
		"combined-provider-targeted-validation",
		{ lineageId: lineage, workspaceRoot: nestedTarget, collectBinding: validatorBinding, reviewerRunAcknowledged: true },
		undefined,
		undefined,
		sessionContext(sessionA),
	);
	const providerValidationDetails = record(providerValidation.details, "combined provider targeted validation");
	if (providerValidationDetails.status !== "closed") t.diagnostic(`targeted-validator capture result: ${JSON.stringify(providerValidationDetails)}`);
	assert.equal(providerValidationDetails.status, "closed");
	assert.equal(providerValidationDetails.outcome, "native-last-event-closure");
	const validationClosure = record(providerValidationDetails.closure, "targeted-validator last-event closure");
	assert.equal(validationClosure.schema, "gentle-ai.review-last-event-closure/v1");
	assert.equal(validationClosure.operation, "review/capture-validation");
	assert.equal(validationClosure.state, "approved");

	// gentle-pi#311 P3: the targeted validator now completes in-process
	// through the same host relay seam as the lens reviewer above — there is
	// no Go-owned pi subprocess, no PATH fixture, and no scratch sandbox to
	// assert for this leg any more; it never reaches the native adapter's
	// own `review capture-validation` invocation, since the relay spawns
	// gentle-ai itself for both materialize and submit.
	assert.equal(validatorReviewer.calls.length, 1, "the in-process targeted validator must complete exactly once");
	assert.ok(validatorReviewer.calls[0]!.promptText.includes(validatorRequestHash), "the targeted-validator prompt must retain the provider request hash");
	assert.equal(nativeCalls.some((call) => call.arguments[0] === "review" && call.arguments[1] === "capture-validation"), false, "the targeted validator must not reach the native adapter directly");

	// Approval no longer burns on its own: it commits one pending
	// acknowledgement and waits for the host to run that exact invocation
	// (gentle-ai #3851). The lineage is still live here on purpose, and running
	// the provider's own tokens is what ends it.
	const pendingAcknowledgement = record(validationClosure.acknowledgement, "approved acknowledgement continuation");
	assert.equal(pendingAcknowledgement.operation, "review.acknowledge-approved");
	const acknowledgementTokens = (pendingAcknowledgement.arguments as readonly Record<string, unknown>[])
		.map((argument) => stringValue(argument.token, "acknowledgement argument token"));
	const beforeAcknowledgement = await native.targetStatus!({ cwd: canonicalB, lineageId: lineage, agent: "pi", ...selection });
	assert.equal(beforeAcknowledgement.authority?.state, "approved", "approved authority must survive until its exact acknowledgement runs");
	await native.acknowledgeApproved!({ cwd: canonicalB, argumentTokens: acknowledgementTokens });

	const terminal = await native.targetStatus!({ cwd: canonicalB, lineageId: lineage, agent: "pi", ...selection });
	assert.equal(terminal.authority, undefined, "the exact acknowledgement must burn the sandbox review authority");
	assert.equal("evidence" in terminal.raw, false, "terminal STATUS must not retain validation evidence");
	assert.equal("staging" in terminal.raw, false, "terminal STATUS must not retain staging state");
	assert.equal("receipt" in terminal.raw, false, "terminal STATUS must not retain a receipt after last-event approval");
	assert.equal(git(canonicalB, "diff", "--cached", "--name-only"), "", "terminal approval must leave no sandbox staging entries");
	assert.deepEqual(candidateJson(RELAY_DEV_BINARY!, sessionA, ["review", "mode", "status", "--cwd", canonicalB, "--json"], environment), isolatedModeAfterSetup, "approval must not change the isolated global or clone-local RDD mode");

	const lifecycleCalls = nativeCalls.filter((call) => call.arguments[0] === "review");
	assert.ok(lifecycleCalls.length > 0);
	assert.ok(lifecycleCalls.every((call) => call.cwd === canonicalB), "every controller-native lifecycle operation must run from B's canonical worktree root");
	const selectionBoundLifecycleCalls = nativeCalls.slice(selectionBoundCallOffset).filter((call) => call.arguments[0] === "review");
	for (const call of selectionBoundLifecycleCalls.filter((call) => call.arguments[1] === "status")) {
		assert.ok(selectionTokens.every((token) => call.arguments.includes(token)), `STATUS must preserve B's exact selected-untracked tokens: ${call.arguments.join(" ")}`);
	}
	const startCall = selectionBoundLifecycleCalls.find((call) => call.arguments[1] === "start");
	assert.ok(startCall, "controller START must reach native");
	assert.ok(selectionTokens.every((token) => startCall!.arguments.includes(token)), "START must preserve B's exact selected-untracked tokens");
	assert.equal(lifecycleCalls.some((call) => call.arguments[1] === "mode" && call.arguments[2] === "enable"), false, "Pi must never enable RDD automatically");
});
