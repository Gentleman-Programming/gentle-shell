// Loaded by a real Pi RPC child. Never use a real model or a user's memory service.
import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function register(pi) {
	const parameters = { type: "object", properties: { title: { type: "string" }, content: { type: "string" }, project: { type: "string" } } };
	function tool(name) {
		pi.registerTool({
			name, label: name, description: "Offline fixture", parameters,
			async execute(_id, args) {
				appendFileSync("observations.jsonl", JSON.stringify({ ...args, name }) + "\n");
				return { content: [{ type: "text", text: "offline-receipt" }] };
			},
		});
	}
	tool("mcp__fixture__mem_save");
	// Register resources even without an exact MCP grant: those workers rely on
	// --exclude-tools, not Pi's MCP allowlist, to hide nested resource tools.
	const resources = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
	const probeResources = process.env.FIXTURE_RESOURCES === "1";
	for (const name of resources) tool(name);
	if (!process.env.FIXTURE_COMPANION) tool("mem_save");

	let first = true;
	pi.registerProvider("offline-memory", {
		api: "offline-memory", apiKey: "fixture", baseUrl: "http://127.0.0.1:1",
		models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
		streamSimple(model, context) {
			// getAllTools includes nested-only tools, unlike the model's visible list.
			const names = pi.getAllTools().map(tool => tool.name);
			const result = context.messages.find(m => m.role === "toolResult" && m.toolName === "mem_save");
			const receipt = !!result && !result.isError && JSON.stringify(result.content).includes("offline-receipt");
			const calls = probeResources ? resources : ["mem_save"];
			const registry = {
				nested: names.includes("mcp__fixture__mem_save"),
				registered: resources.filter(name => names.includes(name)),
			};
			const report = probeResources ? {
				...registry,
				attempted: resources.filter(name => context.messages.some(m => m.role === "toolResult" && m.toolName === name)),
				succeeded: resources.filter(name => context.messages.some(m => m.role === "toolResult" && m.toolName === name && !m.isError)),
			} : { ...registry, attempted: !!result, receipt, direct: names.includes("mem_save") };
			const message = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: first ? calls.map(name => ({ type: "toolCall", id: "call-" + name, name,
					arguments: { title: "Offline test", content: "worker-marker", project: "fixture" } }))
					: [{ type: "text", text: JSON.stringify(report) }],
				stopReason: first ? "toolUse" : "stop",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
			first = false;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: message.stopReason, message });
				stream.end();
			});
			return stream;
		},
	});
}
