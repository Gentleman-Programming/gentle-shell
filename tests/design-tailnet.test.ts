import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { startDesignCanvasServer } from "../lib/design-canvas-server.ts";
import { createDesignCanvas, runDesignTool } from "../lib/gentle-design.ts";
import { tailnetIPv4, designTailnetSnapshot } from "../lib/design-tailnet.ts";
import { DesktopDesignBridge } from "../lib/desktop-design-service.ts";
import { DESKTOP_DESIGN_SERVICE_SCHEMA, type DesktopDesignService } from "../lib/desktop-rpc-design.ts";

test("Tailscale self must be running and have a canonical 100.64/10 IPv4", () => {
	for (const ip of ["100.64.0.0", "100.127.255.255"]) assert.equal(tailnetIPv4({ BackendState: "Running", Self: { Online: true, TailscaleIPs: [ip] } }), ip);
	for (const ip of ["100.63.255.255", "100.128.0.0", "100.064.1.1", "100.64.1.256", "127.0.0.1", "fd7a::1"]) assert.equal(tailnetIPv4({ BackendState: "Running", Self: { Online: true, TailscaleIPs: [ip] } }), undefined);
	for (const state of [{ BackendState: "Stopped", Self: { Online: true, TailscaleIPs: ["100.64.0.1"] } }, { BackendState: "Running", Self: { Online: false, TailscaleIPs: ["100.64.0.1"] } }, null]) assert.equal(tailnetIPv4(state), undefined);
});

test("only locally assigned self and status peers form the listener allowlist", () => {
	const status = { BackendState: "Running", Self: { Online: true, TailscaleIPs: ["100.64.1.1"] }, Peer: { a: { TailscaleIPs: ["100.65.2.3", "10.0.0.1"] }, b: { TailscaleIPs: ["100.128.1.1"] } } };
	assert.equal(designTailnetSnapshot(status, ["100.64.1.2"]), undefined);
	const result = designTailnetSnapshot(status, ["100.64.1.1"]);
	assert.equal(result?.address, "100.64.1.1");
	assert.deepEqual([...result!.peers], ["100.64.1.1", "100.65.2.3"]);
});

test("live tailnet listener accepts self, isolates origins, serves sandboxed artboards and closes", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "design-tailnet-live-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "system.html"), "<p>system</p>");
	const server = await startDesignCanvasServer({ designRoot: cwd, onComment: () => {} });
	t.after(() => server.close());
	if (!server.tailnetUrl) return t.skip("no locally bound Tailscale listener");
	const remote = new URL(server.tailnetUrl);
	assert.equal(remote.pathname, new URL(server.url).pathname);
	const get = (url: URL, headers: Record<string, string> = {}) => new Promise<{ status: number; csp: string }>((resolve, reject) => {
		const req = request(url, { headers }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0, csp: String(res.headers["content-security-policy"] ?? "") })); });
		req.on("error", reject); req.end();
	});
	assert.equal((await get(remote)).status, 200);
	assert.equal((await get(remote, { Origin: new URL(server.url).origin })).status, 403);
	assert.equal((await get(new URL(server.url), { Origin: remote.origin })).status, 403);
	assert.equal((await get(remote, { Host: new URL(server.url).host })).status, 421);
	const artboard = await get(new URL(`${remote.pathname}system.html`, remote));
	assert.equal(artboard.status, 200);
	assert.ok(artboard.csp.includes(`frame-ancestors http://127.0.0.1:${server.port} http://localhost:${server.port} ${remote.origin}`));
	assert.ok(artboard.csp.includes("sandbox allow-scripts"));
	await server.close();
	await assert.rejects(new Promise<void>((resolve, reject) => {
		const req = request(remote, (res) => { res.resume(); resolve(); });
		req.on("error", reject); req.end();
	}));
});

test("canvas keeps share path in sync without including it in tool results and clears it on stop", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "design-tailnet-test-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, "design", "alpha"), { recursive: true });
	writeFileSync(join(cwd, "design", "alpha", "design.json"), JSON.stringify({ artboards: [] }));
	let closed = 0;
	const canvas = createDesignCanvas(() => {}, { env: { GENTLE_DESIGN_OPEN_BROWSER: "0" }, startServer: async () => ({ url: "http://127.0.0.1:1234/token/", tailnetUrl: "http://100.64.1.1:4321/token/", token: "token", port: 1234, connectedClients: () => 0, show: () => 0, close: async () => { closed++; } }) });
	const result = await runDesignTool(cwd, { action: "open", slug: "alpha" }, canvas);
	assert.equal(canvas.tailnetUrl?.(), "http://100.64.1.1:4321/token/d/alpha/");
	assert.equal(JSON.stringify(result).includes("100.64.1.1"), false);
	assert.equal(await canvas.stop(), true);
	assert.equal(closed, 1);
	assert.equal(canvas.tailnetUrl?.(), undefined);
});

test("tailnet capability follows URL trust for reads and never enters events", async () => {
	let observer: ((transition: any) => void) | undefined;
	const service: DesktopDesignService = { schema: DESKTOP_DESIGN_SERVICE_SCHEMA, read: async () => ({ running: true, slug: null, connectedClients: 0 }), url: () => "http://127.0.0.1:1/token/", tailnetUrl: () => "http://100.64.0.1:2/token/", listDesigns: () => [], observe: (_options: any, callback: any) => { observer = callback; return () => {}; }, dispose() {} };
	for (const trusted of [false, true]) {
		const bridge = new DesktopDesignBridge({} as any, { discover: async () => service, trusted: () => trusted });
		bridge.attach({} as any);
		const events: any[] = [];
		bridge.wire((_name, data) => events.push(data));
		const omitted = await bridge.handle("get_design_canvas", {});
		assert.equal((omitted as any).data.tailnetUrl, undefined);
		const included = await bridge.handle("get_design_canvas", { includeUrl: true });
		assert.equal((included as any).data.tailnetUrl, trusted ? service.tailnetUrl() : undefined);
		observer!({ transition: "open", running: true, slug: null, connectedClients: 0, tailnetUrl: service.tailnetUrl() });
		assert.equal(events[0].tailnetUrl, undefined);
	}
});
