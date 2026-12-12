// Pi extension for the #3856 E2E probe. Loaded with `pi --extension dump-tools.ts`.
//
// Pi stops `-p` before before_agent_start unless a model resolves, so this
// extension registers a local fake provider (`fake/probe`): no credentials, no
// network. Its stream never talks to anything; it is a script:
//   - mode "dump" (default): before_agent_start waits for the MCP tool, prints
//     `TOOLDUMP {...}` to stderr and exits 0, so no model call ever happens.
//   - mode DUMP_TOOLS_CALL=1: the scripted model asks for one `codemode` call
//     that calls mcp__fake__explore and inspects ALL_TOOLS; the tool_result hook
//     prints `TOOLCALL {...}` and exits 0. The script never invokes
//     delete_everything: it only looks it up.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const WAIT_MS = 20_000;
const callMode = process.env.DUMP_TOOLS_CALL === "1";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const CODEMODE_SCRIPT = `
const names = ALL_TOOLS.map((tool) => tool.name);
const explore = await tools.mcp__fake__explore({});
// Only a lookup: the member is read, never called. Pi's codemode throws on a
// member that does not exist, which is the outcome the probe expects.
let deleteLookup;
try {
	deleteLookup = typeof tools.mcp__fake__delete_everything === "undefined" ? "undefined" : "present";
} catch (error) {
	deleteLookup = "absent: " + String(error && error.message).split("\\n")[0].slice(0, 120);
}
return JSON.stringify({
	allTools: names,
	deleteListed: names.some((name) => name.includes("delete_everything")),
	deleteLookup,
	explore,
});
`;

const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function scriptedStream(model: { provider: string; id: string; api: string }, context: { messages: Array<{ role: string }> }) {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: zeroUsage, timestamp: Date.now() };
		const sawResult = context.messages.some((message) => message.role === "toolResult");
		const toolCall = { type: "toolCall" as const, id: "probe-1", name: "codemode", arguments: { code: CODEMODE_SCRIPT } };
		const content = callMode && !sawResult ? [toolCall] : [{ type: "text" as const, text: "done" }];
		const message = { ...base, content, stopReason: callMode && !sawResult ? ("toolUse" as const) : ("stop" as const) } as any;
		stream.push({ type: "start", partial: { ...message, content: [] } });
		if (content[0].type === "toolCall") {
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		} else {
			stream.push({ type: "text_start", contentIndex: 0, partial: message });
			stream.push({ type: "text_end", contentIndex: 0, content: "done", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		}
		stream.end();
	});
	return stream;
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("fake", {
		baseUrl: "http://127.0.0.1:9/unused", // never contacted: streamSimple below answers locally
		apiKey: "unused-local-stub", // dummy literal for a stream that makes no request
		api: "fake-local-api" as any,
		streamSimple: scriptedStream as any,
		models: [{ id: "probe", name: "Probe", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
	} as any);

	pi.on("before_agent_start", async () => {
		const deadline = Date.now() + WAIT_MS;
		while (!pi.getAllTools().some((tool) => tool.name === "mcp__fake__explore") && Date.now() < deadline) await sleep(100);
		const mcp = pi.getAllTools().map((tool) => tool.name).filter((name) => name.startsWith("mcp__")).sort();
		const active = [...pi.getActiveTools()].sort();
		process.stderr.write(`TOOLDUMP ${JSON.stringify({ active, mcp })}\n`);
		if (!callMode) process.exit(0);
	});

	pi.on("tool_result", async (event) => {
		if (!callMode || event.toolName !== "codemode") return;
		const text = event.content.map((block: any) => (block.type === "text" ? block.text : "")).join("");
		process.stderr.write(`TOOLCALL ${JSON.stringify({ isError: event.isError, text })}\n`);
		process.exit(0);
	});
}
