import {
	createBashToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { bundledGentlePiAgentHome } from "../lib/agent-home.ts";
import { isInteractiveRpcHost } from "../lib/rpc-host.ts";
import { keepNativeWorkingRow, shellEnabled } from "../lib/shell-bar.ts";
import {
	mergeDisabledTools,
	PI_PRETTY_SUPPRESSED_TOOL_NAMES,
	quietToolsEnabled,
} from "../lib/quiet-tools-config.ts";

type PiPrettyExtension = (pi: unknown, deps?: unknown) => unknown;

let piPrettyExtensionPromise: Promise<PiPrettyExtension> | undefined;

// Reuse is optional: a file that cannot be read is just not a match.
function fileIdentity(path: string | URL): string | undefined {
	try {
		const { dev, ino } = statSync(path, { bigint: true });
		return `${dev}:${ino}`;
	} catch {
		return undefined;
	}
}

// Native imports inside pi-pretty bypass Pi's extension aliases. Reuse the
// running CLI's bundle only for pi-pretty's own copy of that exact SDK. The CLI
// is matched as a file, because argv keeps the link Pi was started from.
function prettySdkHook() {
	const mode = process.argv.indexOf("--mode", 2);
	if (mode < 0 || !isInteractiveRpcHost(process.argv[mode + 1] ?? "")) return;
	const running = process.argv[1] && fileIdentity(process.argv[1]);
	if (!running) return;
	const prettyDir = new URL(".", import.meta.resolve("@heyhuynhgiabuu/pi-pretty")).href;
	return registerHooks({
		resolve(specifier, context, next) {
			const resolved = next(specifier, context);
			if (specifier !== "@earendil-works/pi-coding-agent" || !context.parentURL?.startsWith(prettyDir)) return resolved;
			const bundle = new URL("./bundle/index.js", resolved.url);
			if (fileIdentity(new URL("./cli.js", bundle)) !== running || !existsSync(bundle)) return resolved;
			return next(bundle.href, context);
		},
	});
}

async function importPiPretty() {
	const hook = prettySdkHook();
	try {
		return await import("@heyhuynhgiabuu/pi-pretty");
	} finally {
		hook?.deregister();
	}
}

async function loadPiPrettyExtension(): Promise<PiPrettyExtension> {
	return piPrettyExtensionPromise ??= importPiPretty().then(
		(piPrettyModule) => {
			const moduleCandidate: unknown = piPrettyModule;
			const extension =
				typeof moduleCandidate === "function"
					? moduleCandidate
					: piPrettyModule.default;
			if (typeof extension !== "function") {
				throw new TypeError("pi-pretty must export an extension function");
			}
			return extension as PiPrettyExtension;
		},
	);
}

// S9: pi-pretty keeps its FFF database under deps.sdk.getAgentDir(), falling
// back to $HOME/.pi/agent whatever agent home Pi runs with. In a bundled
// Gentle Shell it gets the agent home; a deps.sdk also replaces the host tool
// factories it would otherwise import, so the same five come along. Elsewhere,
// and for a host that already passes its own sdk, Pi's deps stay unchanged.
function withAgentHome(deps: unknown, env: NodeJS.ProcessEnv): unknown {
	const agentHome = bundledGentlePiAgentHome(env);
	const given = (deps ?? {}) as { sdk?: unknown };
	if (agentHome === undefined || given.sdk !== undefined) return deps;
	return {
		...given,
		sdk: {
			createReadToolDefinition,
			createBashToolDefinition,
			createLsToolDefinition,
			createFindToolDefinition,
			createGrepToolDefinition,
			getAgentDir: () => agentHome,
		},
	};
}

export default async function gentlePiPrettyExtension(
	pi: unknown,
	deps?: unknown,
	bundled?: PiPrettyExtension,
	env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
	// gentle-shell#1690: a delegated child has no transcript to prettify, and
	// the upstream fallback would start its own file indexing in every child.
	if (env.GENTLE_PI_AGENTS_CHILD === "1") return undefined;
	if (quietToolsEnabled()) {
		process.env.PRETTY_DISABLE_TOOLS = mergeDisabledTools(
			process.env.PRETTY_DISABLE_TOOLS,
			PI_PRETTY_SUPPRESSED_TOOL_NAMES,
		);
	}
	const extension = bundled ?? await loadPiPrettyExtension();
	deps = withAgentHome(deps, env);
	if (!shellEnabled(env)) return extension(pi, deps);
	const api = pi as ExtensionAPI;
	// Scope interception to this bundled dependency, never to the shared host UI.
	// Its tools/autocomplete/status APIs pass through; prompt ownership stays with
	// Gentle Shell (or a genuine third-party editor). This also blocks stale restores.
	const owned = new Set(["setEditorComponent", "setWorkingIndicator", "setWorkingMessage", "setWorkingVisible"]);
	const delegated = new Proxy(api, {
		get(target, key) {
			if (key !== "on") return Reflect.get(target, key);
			return (event: Parameters<ExtensionAPI["on"]>[0], handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				api.on(event, ((event: unknown, ctx: ExtensionContext) => {
					if (ctx.mode !== "tui") return handler(event, ctx);
					const ui = new Proxy(ctx.ui, {
						get(target, key) {
							return owned.has(String(key)) ? () => {} : Reflect.get(target, key);
						},
					});
					return handler(event, new Proxy(ctx, { get: (target, key) => key === "ui" ? ui : Reflect.get(target, key) }));
				}) as never);
			};
		},
	});
	// pi-pretty's hidden-thinking API is global. Its best-effort private per-row
	// patch can miss the host's actual component class and then animate every
	// historical Thinking row. Gentle Shell chooses the robust presentation:
	// keep collapsed labels static while preserving the separate working frame.
	const previousThinkingIndicator = process.env.PRETTY_THINKING_INDICATOR;
	process.env.PRETTY_THINKING_INDICATOR = "off";
	let result: unknown;
	try {
		result = await extension(delegated, deps);
	} finally {
		if (previousThinkingIndicator === undefined) delete process.env.PRETTY_THINKING_INDICATOR;
		else process.env.PRETTY_THINKING_INDICATOR = previousThinkingIndicator;
	}
	// GentlePromptEditor already carries the live working state in its frame.
	// Hide Pi's separate loader row to avoid repeating Thinking above the input;
	// transcript thinking blocks remain untouched as historical reasoning markers.
	// Inside Herdr the row stays: its native Pi detection reads it.
	api.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui" && !keepNativeWorkingRow(env)) ctx.ui.setWorkingVisible(false);
	});
	api.on("session_shutdown", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWorkingVisible(true);
		ctx.ui.setWorkingIndicator();
		ctx.ui.setWorkingMessage();
	});
	return result;
}
