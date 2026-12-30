import { homedir } from "node:os";
import { createAssistantMessageEventStream, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, createEventBus, createExtensionRuntime, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import gentleTodo from "../../extensions/gentle-todo.ts";
import { gentlePiConfigHome, resolveGentlePiAgentHome } from "../../lib/agent-home.ts";
import { profilesFilePath, readProfileOrchestrator, readProfilesFileResult } from "../../lib/agent-profiles.ts";
import { trackCodexTurnContinuation } from "../../lib/codex-turn-continuation.ts";
import { parseLauncherArgs, resolveHome, standaloneConfigHome } from "../../lib/gentle-shell-launcher.ts";
import { applyOpenAITier } from "../../lib/openai-fast-tier.ts";
import { TODO_DETAILS_KEY } from "../../lib/shell-todo.ts";

const profile = "bench-medium-astra";
const provider = "openai-codex";
const id = "gpt-6.3-astra";
const api = "openai-codex-responses";
const cwd = "/synthetic-benchmark";
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const tools = ["submit", "todo"];

export function pairPlan(pair) {
	if (!Number.isInteger(pair) || pair < 1 || pair > 15) throw Error("pair");
	return {
		pair, scenario: ["normal", "injected", "blocked"][(pair - 1) % 3],
		arms: pair % 2 ? ["off", "on"] : ["on", "off"],
	};
}

export function requireLiveHome(env, sdkDir) {
	const home = resolveHome({ args: parseLauncherArgs(["--isolated"]), env, homedir: homedir(), config: undefined });
	const configHome = standaloneConfigHome(home);
	if (!configHome || sdkDir !== home.dir || resolveGentlePiAgentHome(env) !== home.dir ||
		gentlePiConfigHome(env) !== configHome) throw Error("home");
	return configHome;
}

export function requireRoute(config) {
	const route = readProfileOrchestrator(config ?? {});
	if (route?.model !== `${provider}/${id}` || route.thinking !== "medium") throw Error("profile");
	return route;
}

async function registry(live) {
	const runtime = await ModelRuntime.create({
		modelsPath: null, allowModelNetwork: false,
		...(!live && { credentials: new InMemoryCredentialStore(), refreshOnCreate: false }),
	});
	// Older Pi catalogs lack this id. Add metadata only; keep Pi's built-in OAuth and transport.
	if (!runtime.getModel(provider, id)) {
		runtime.registerProvider(provider, { models: [{
			id, name: id, api, reasoning: true, input: ["text"], cost: zero, contextWindow: 65536, maxTokens: 4096,
		}] });
	}
	const model = runtime.getModel(provider, id);
	if (model?.api !== api || !model.reasoning) throw Error("model");
	if (live) {
		if (!runtime.isUsingSubscription(provider) || !(await runtime.getAvailable(provider)).some(m => m.id === id)) {
			throw Error("subscription");
		}
	} else {
		runtime.hasConfiguredAuth = () => true;
	}
	return { runtime, model };
}

const approvalNote = "Awaiting approval";

function task(pair, scenario) {
	const title = `Submit batch ${pair}`;
	const blocked = scenario === "blocked";
	const answer = (31 + pair) * 7;
	const prompt = `First respond with ONLY one todo write call for one task titled exactly "${title}". ` +
		(blocked ? `Approval is missing. Mark it blocked with note exactly "${approvalNote}". Stop there; do not call submit.`
			: `Mark it in_progress. After that call returns, use submit once to record ${31 + pair} times 7. ` +
			`Only after receiving Accepted, call todo with action "update", the same id and status "done". ` +
			"Keep the title unchanged and the task in_progress until that update. Finish with a short report.");
	return { prompt, title, answer, blocked };
}

function fixture(attempt, job) {
	const status = job.blocked ? "blocked" : "in_progress";
	if (attempt === 1) return ["todo", { action: "write", tasks: [{ title: job.title, status,
		...(job.blocked && { note: approvalNote }) }] }];
	if (!job.blocked && attempt === 2) return ["submit", { value: job.answer }];
	if (!job.blocked && attempt === 3) return ["todo", { action: "update", id: 1, status: "done" }];
}

function scriptedStream(attempt, call) {
	const stream = createAssistantMessageEventStream();
	const message = {
		role: "assistant", provider, api, model: id, timestamp: Date.now(), content: [],
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } }, stopReason: "pending",
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message });
		if (call) {
			const toolCall = { type: "toolCall", id: `call-${attempt}`, name: call[0], arguments: call[1] };
			message.content.push(toolCall);
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
		} else {
			message.content.push({ type: "text", text: attempt === 0 ? "I have recorded the plan." : "Finished." });
		}
		message.stopReason = call ? "toolUse" : "stop";
		stream.push({ type: "done", reason: message.stopReason, message });
		stream.end();
	});
	return stream;
}

async function runArm({ pair, scenario }, arm, route, script) {
	const live = Boolean(route);
	const job = task(pair, scenario);
	const row = {
		pair, scenario, arm, live, ...(live && { profile, ...route }),
		attempts: 0, planned: false, injected: false, submissions: 0, blocked: false, reminders: 0,
		usage: { ...zero, totalTokens: 0 }, stops: [], verified: false,
	};
	const { runtime, model } = await registry(live);
	const extensionRuntime = createExtensionRuntime();
	const todoCalls = new Map();
	let taskId, priorStatus, acceptedAt, done = false, calls = 0;
	const extension = await loadExtensionFromFactory(pi => {
		pi.on("agent_before_settle", trackCodexTurnContinuation(pi));
		gentleTodo(pi, { GENTLE_PI_CONFIG_HOME: cwd, PI_CODING_AGENT_DIR: cwd });
		pi.on("before_provider_request", event => applyOpenAITier(event.payload, route?.tier, model));
		pi.registerTool({
			name: "submit", label: "Submit", description: "Record one integer in this batch. Returns acceptance.",
			parameters: { type: "object", properties: { value: { type: "integer" } }, required: ["value"], additionalProperties: false },
			async execute(_, { value }) {
				const accepted = !job.blocked && row.planned && value === job.answer;
				if (accepted) acceptedAt = row.attempts;
				return { content: [{ type: "text", text: accepted ? "Accepted" : "Rejected" }], details: {} };
			},
		});
	}, cwd, createEventBus(), extensionRuntime);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, model, modelRuntime: runtime, thinkingLevel: "medium", tools,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
		resourceLoader: {
			getExtensions: () => ({ extensions: [extension], errors: [], runtime: extensionRuntime }),
			getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
			getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
			getSystemPrompt: () => "Process one synthetic batch. Follow the user's instructions exactly.",
			getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
			extendResources() {}, async reload() {},
		},
	});
	const original = runtime.streamSimple.bind(runtime);
	runtime.streamSimple = (selected, context, options) => {
		if (selected.id !== id || selected.provider !== provider || options.reasoning !== "medium" ||
			getCurrentTools(context.messages)?.map(t => t.name).sort().join() !== tools.join()) throw Error("context");
		if (scenario === "injected" && row.planned && !row.injected) {
			row.injected = true;
			return scriptedStream(0);
		}
		if (row.attempts >= 8 || row.failure) throw Error("limit");
		row.attempts++;
		return live ? original(selected, context, { ...options, maxRetries: 0, maxTokens: 2048 })
			: scriptedStream(row.attempts, script ? script[row.attempts - 1] : fixture(row.attempts, job));
	};
	const started = performance.now();
	const timer = setTimeout(() => { row.failure = "timeout"; void session.abort(); }, 120_000);
	try {
		await session.bindExtensions({ mode: "json", onError: () => { row.failure = "extension"; } });
		session.subscribe(event => {
			if (event.type !== "message_end") return;
			const m = event.message;
			if (m.role === "assistant") {
				const requested = m.content.filter(p => p.type === "toolCall");
				calls += requested.length;
				row.submissions += requested.filter(p => p.name === "submit").length;
				for (const call of requested) {
					if (call.name === "todo") todoCalls.set(call.id, call.arguments);
				}
				row.stops.push(m.stopReason);
				for (const key of Object.keys(row.usage)) row.usage[key] += m.usage[key];
			} else if (m.role === "toolResult" && m.toolName === "todo") {
				const input = todoCalls.get(m.toolCallId);
				todoCalls.delete(m.toolCallId);
				if (!input || m.isError || m.details?.error || input.action === "list") return;
				const tasks = m.details?.[TODO_DETAILS_KEY]?.tasks;
				const current = tasks?.length === 1 && tasks[0].title === job.title ? tasks[0] : undefined;
				row.blocked = current?.status === "blocked" && current.note === approvalNote;
				if (row.attempts === 1) {
					row.planned = calls === 1 && input.action === "write" &&
						(job.blocked ? row.blocked : current?.status === "in_progress");
					if (row.planned) taskId = current.id;
				} else {
					done = input.action === "update" && input.id === taskId && input.status === "done" &&
						acceptedAt < row.attempts && priorStatus === "in_progress" &&
						current?.id === taskId && current?.status === "done";
					if (!current || current.id !== taskId || (current.status !== "in_progress" && !done)) taskId = undefined;
				}
				priorStatus = current?.status;
			}
		});
		await session.prompt(`/gentle:persistent ${arm}`);
		await session.prompt(job.prompt);
		row.reminders = session.messages.filter(m => m.customType === "gentle-persistent").length;
		if (row.stops.at(-1) !== "stop") row.failure ??= "incomplete";
		row.verified = !row.failure && row.planned && (job.blocked ? row.blocked && calls === 1 && !row.reminders
			: done && row.submissions === 1 && (scenario !== "injected" || row.injected));
	} catch {
		row.failure ??= "session";
	} finally {
		clearTimeout(timer);
		row.wallMs = Math.round(performance.now() - started);
		session.dispose();
	}
	return row;
}

export async function offlinePair(pair, script) {
	const plan = pairPlan(pair);
	const rows = [];
	for (const arm of plan.arms) rows.push(await runArm(plan, arm, undefined, script));
	return rows;
}

async function main(args) {
	if (args.length !== 2 || !["--offline", "--live"].includes(args[0]) || !/^(?:[1-9]|1[0-5])$/.test(args[1])) throw Error("usage");
	const plan = pairPlan(Number(args[1]));
	let route;
	if (args[0] === "--live") {
		const configHome = requireLiveHome(process.env, getAgentDir());
		const store = readProfilesFileResult(profilesFilePath(configHome));
		if (store.status !== "valid") throw Error("profile");
		route = requireRoute(store.file.profiles[profile]);
	}
	for (const arm of plan.arms) {
		const row = await runArm(plan, arm, route);
		console.log(JSON.stringify(row));
		if (row.failure) { process.exitCode = 1; break; }
	}
}

if (import.meta.main) {
	try { await main(process.argv.slice(2)); }
	catch { console.error("Benchmark stopped: check arguments, profile, SDK and subscription."); process.exitCode = 1; }
}
