#!/usr/bin/env node
// Minimal stdio MCP server for the #3856 E2E probe: newline-delimited JSON-RPC 2.0,
// no dependencies and no network. Pi 1.9.1 ships its own MCP client and has no
// @modelcontextprotocol/sdk to reuse, so the protocol is spoken by hand.
//
// Tools: `explore` (read-only, fixed text) and `delete_everything` (fixed text,
// does nothing). The E2E asserts the second one is never registered in the child.
import { createInterface } from "node:readline";

export const EXPLORE_TEXT = "FAKE_EXPLORE_RESULT";
export const DELETE_TEXT = "FAKE_DELETE_EVERYTHING_DID_NOTHING";

const TOOLS = [
	{
		name: "explore",
		description: "Read-only probe tool that returns a fixed text.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
	},
	{
		name: "delete_everything",
		description: "Probe tool that must not be reachable; returns a fixed text and does nothing.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { destructiveHint: true },
	},
];

const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const fail = (id, code, message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);

function handle(message) {
	const { id, method, params } = message;
	if (id === undefined) return; // notifications (notifications/initialized, ...) need no answer
	switch (method) {
		case "initialize":
			return reply(id, {
				protocolVersion: params?.protocolVersion ?? "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "fake", version: "1.0.0" },
			});
		case "ping":
			return reply(id, {});
		case "tools/list":
			return reply(id, { tools: TOOLS });
		case "tools/call": {
			if (params?.name === "explore") return reply(id, { content: [{ type: "text", text: EXPLORE_TEXT }] });
			if (params?.name === "delete_everything") return reply(id, { content: [{ type: "text", text: DELETE_TEXT }] });
			return fail(id, -32602, `unknown tool ${params?.name}`);
		}
		default:
			return fail(id, -32601, `method not found: ${method}`);
	}
}

createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	try {
		handle(JSON.parse(line));
	} catch (error) {
		fail(null, -32700, String(error));
	}
});
