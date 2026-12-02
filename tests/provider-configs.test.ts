import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
// The generated module is the published contract hosts import, not lib/.
import { getProviderConfigs } from "../runtime/provider-configs.mjs";

function withRuntime(run: (runtime: ModelRuntime, authPath: string) => Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), "provider-configs-"));
		const authPath = join(dir, "auth.json");
		const saved = process.env.NAN_API_KEY;
		delete process.env.NAN_API_KEY;
		try {
			const runtime = await ModelRuntime.create({ authPath, modelsPath: join(dir, "models.json") });
			await run(runtime, authPath);
		} finally {
			if (saved === undefined) delete process.env.NAN_API_KEY;
			else process.env.NAN_API_KEY = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function secretInteraction(value: string) {
	const prompts: string[] = [];
	return {
		prompts,
		interaction: {
			signal: new AbortController().signal,
			notify() {},
			async prompt(p: { type: string }) {
				prompts.push(p.type);
				return value;
			},
		},
	};
}

test("getProviderConfigs lists the providers gentle-pi registers, starting with NaN", () => {
	assert.deepEqual(getProviderConfigs().map((provider) => provider.id), ["nan"]);
});

test("a runtime without extensions lists NaN as an unconfigured API-key provider once registered", withRuntime(async (runtime) => {
	assert.equal(runtime.getProviders().some((provider) => provider.id === "nan"), false);
	for (const provider of getProviderConfigs()) runtime.registerNativeProvider(provider);
	const nan = runtime.getProviders().find((provider) => provider.id === "nan");
	assert.ok(nan, "NaN must be listed after registration");
	assert.equal(typeof nan.auth?.apiKey?.login, "function");
	assert.equal(runtime.getProviderAuthStatus("nan").configured, false);
}));

test("signing in to NaN asks for a secret and stores it as /login does", withRuntime(async (runtime, authPath) => {
	for (const provider of getProviderConfigs()) runtime.registerNativeProvider(provider);
	const { prompts, interaction } = secretInteraction("  test-key  ");
	await runtime.login("nan", "api_key", interaction as never);
	assert.deepEqual(prompts, ["secret"]);
	assert.equal(runtime.getProviderAuthStatus("nan").configured, true);
	const stored = JSON.parse(readFileSync(authPath, "utf8"));
	assert.deepEqual(stored.nan, { type: "api_key", key: "test-key" });
}));

interface CapturedRequest {
	path: string;
	authorization?: string;
	body: string;
}

/** Answers every request with a 500 stub so the stream settles without a network peer. */
async function withStubServer(run: (baseUrl: string, requests: CapturedRequest[]) => Promise<void>) {
	const requests: CapturedRequest[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			requests.push({
				path: `${req.method} ${req.url ?? ""}`,
				authorization: req.headers.authorization,
				body: Buffer.concat(chunks).toString("utf8"),
			});
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "stub" } }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = server.address() as AddressInfo;
		await run(`http://127.0.0.1:${port}/v1`, requests);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("a NaN stream started outside the extension loader sends the exact completions request", async () => {
	await withStubServer(async (baseUrl, requests) => {
		const [nan] = getProviderConfigs();
		const model = { ...nan.getModels()[0], baseUrl };
		const stream = nan.streamSimple(model as never, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { apiKey: "test-key", maxRetries: 0 } as never);
		await stream.result();

		assert.equal(requests.length, 1);
		const [request] = requests;
		assert.equal(request.path, "POST /v1/chat/completions");
		assert.equal(request.authorization, "Bearer test-key");
		assert.deepEqual(JSON.parse(request.body), {
			model: model.id,
			messages: [{ role: "user", content: "hi" }],
			stream: true,
			stream_options: { include_usage: true },
			store: false,
			max_completion_tokens: model.maxTokens,
		});
	});
});

test("a model with a maxTokensField compat sends that field instead of the default", async () => {
	await withStubServer(async (baseUrl, requests) => {
		const [nan] = getProviderConfigs();
		const catalogued = nan.getModels().find((entry) => entry.id === "deepseek-v4-flash");
		assert.ok(catalogued, "the catalog must still declare deepseek-v4-flash");
		const model = { ...catalogued, baseUrl };
		const stream = nan.streamSimple(model as never, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { apiKey: "test-key", maxRetries: 0 } as never);
		await stream.result();

		assert.equal(requests.length, 1);
		const body = JSON.parse(requests[0].body) as Record<string, unknown>;
		assert.equal(body.model, "deepseek-v4-flash");
		assert.equal(body.max_tokens, model.maxTokens);
		assert.equal(body.max_completion_tokens, undefined);
	});
});

test("an empty NaN key is rejected and nothing is stored", withRuntime(async (runtime, authPath) => {
	for (const provider of getProviderConfigs()) runtime.registerNativeProvider(provider);
	const { interaction } = secretInteraction("   ");
	await assert.rejects(runtime.login("nan", "api_key", interaction as never), /NaN requires a non-empty API key/);
	assert.equal(runtime.getProviderAuthStatus("nan").configured, false);
	let stored: Record<string, unknown> = {};
	try {
		stored = JSON.parse(readFileSync(authPath, "utf8"));
	} catch {}
	assert.equal(stored.nan, undefined);
}));
