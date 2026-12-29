import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAgentHomeDirectory } from "../lib/agent-model-resolution.ts";
import { USER_PI_HOME_ENV } from "../lib/gentle-shell-launcher.ts";
import { createNativeFullscreenInteraction } from "../lib/native-fullscreen-interaction.ts";
import { withOverlayRepaint } from "../lib/overlay-repaint.ts";
import { createStatsLoader, currentSessionStats, hasReadableSessionsRoot, type StatsLoader } from "../lib/stats-collector.ts";
import { DESKTOP_STATS_SERVICE_CHANNEL, DESKTOP_STATS_SERVICE_SCHEMA, type DesktopStatsOwnerRead, type DesktopStatsService } from "../lib/desktop-rpc-stats.ts";
import { StatsView } from "../lib/stats-view.ts";
import { effectiveKey, loadKeymaps, type KeymapBindings } from "../lib/keymaps.ts";

// Gentle Stats: /gentle:stats opens a full-terminal panel over local Pi
// session history (tokens, cost, models, activity). It only reads the
// session files Pi already writes; nothing new is persisted.
//
// History spans two homes: the active one (Gentle Shell's isolated home) and
// the user's regular Pi home, which the launcher records before isolating.
// Launched without it (plain pi, or an older launcher), the conventional
// ~/.pi/agent stands in. The loader reads an alias of the same root once and
// counts a session copied into both homes once.

export const STATS_COMMAND_NAME = "gentle:stats";

/** Optional shortcut; there is no default key because the common alt+ keys are taken. A key saved in keymaps.json applies when the variable is unset. */
export function statsViewKey(env: NodeJS.ProcessEnv = process.env, bindings: KeymapBindings = {}): string | undefined {
	return effectiveKey("stats.view", env, bindings);
}

/** The sessions roots /gentle:stats reads: the active home and the user's original Pi home. */
export function statsSessionRoots(agentDir: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
	const userHome = env[USER_PI_HOME_ENV] || join(home, ".pi", "agent");
	return [join(agentDir, "sessions"), join(userHome, "sessions")];
}

export interface GentleStatsDeps {
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	sessionsRoots?: () => readonly string[];
	loader?: StatsLoader;
}

export default function gentleStats(pi: ExtensionAPI, deps: GentleStatsDeps = {}): void {
	const env = deps.env ?? process.env;
	const now = deps.now ?? (() => Date.now());
	const sessionsRoots = deps.sessionsRoots ?? (() => statsSessionRoots(getAgentDir(), env));
	// One loader per process keeps its per-file cache across openings.
	const loader = deps.loader ?? createStatsLoader();
	const overlays = new Set<StatsView>();

	// Desktop's `get_usage_stats` reaches this panel's own loader (and its
	// size/mtime cache) only through this versioned, adapter-shaped seam — the
	// stats analogue of the jobs/agents owner services. Desktop also includes
	// the direct JSONL sessions written by Gentle Agents.
	const readForDesktop = async (): Promise<DesktopStatsOwnerRead> => {
		const roots = sessionsRoots();
		const subagentRoot = deps.sessionsRoots ? undefined : join(resolveAgentHomeDirectory({ env, home: homedir() }), "gentle-agents", "sessions");
		if (!(await hasReadableSessionsRoot(subagentRoot ? [...roots, subagentRoot] : roots))) return { kind: "unavailable" };
		return { kind: "ok", sessions: await loader.load(roots, subagentRoot), now: now() };
	};
	const unsubscribeDesktopStatsService = pi.events?.on?.(DESKTOP_STATS_SERVICE_CHANNEL, (payload: unknown) => {
		if (!payload || typeof payload !== "object") return;
		const request = payload as Partial<{ respond(service: DesktopStatsService): void }>;
		if (typeof request.respond !== "function") return;
		let disposed = false;
		try {
			request.respond({
				schema: DESKTOP_STATS_SERVICE_SCHEMA,
				read: async () => (disposed ? { kind: "unavailable" } : readForDesktop()),
				dispose: () => { disposed = true; },
			});
		} catch {
			/* obsolete requester: discovery expires closed */
		}
	});

	const openOverlay = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (ctx.mode !== "tui") {
			ctx.ui.notify("The stats overlay requires TUI mode.", "warning");
			return;
		}
		let view: StatsView | undefined;
		await ctx.ui.custom<null>(
			(tui, theme, _keybindings, done) => {
				const close = withOverlayRepaint(tui, done);
				view = new StatsView({
					theme,
					rows: () => Math.max(0, tui.terminal.rows),
					cwd: ctx.sessionManager.getCwd(),
					now,
					load: () => loader.load(sessionsRoots()),
					current: () => currentSessionStats(ctx.sessionManager.getEntries(), { sessionId: ctx.sessionManager.getSessionId() ?? "", now: now() }),
					onClose: () => close(null),
					requestRender: () => tui.requestRender(),
				});
				overlays.add(view);
				// Open at once with a loading state; the scan repaints when it settles.
				void view.load();
				const interaction = createNativeFullscreenInteraction({
					keyboardTarget: view,
					requestRender: () => tui.requestRender(),
				});
				interaction.addChild(view);
				return interaction;
			},
			{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0, anchor: "center" } },
		).finally(() => {
			view?.dispose();
			if (view) overlays.delete(view);
		});
	};

	pi.registerCommand(STATS_COMMAND_NAME, {
		description: "Show local Pi usage stats: activity heatmap, tokens, cost, models, and this session. r cycles the range, s the project scope.",
		handler: async (_args, ctx) => openOverlay(ctx),
	});
	const viewKey = statsViewKey(env, loadKeymaps(env).bindings);
	if (viewKey) {
		pi.registerShortcut(viewKey as Parameters<ExtensionAPI["registerShortcut"]>[0], {
			description: "Show local Pi usage stats",
			handler: async (ctx) => openOverlay(ctx),
		});
	}
	pi.on("session_shutdown", () => {
		// The owner service leaves the bus with the session, so a replaced
		// runtime is never discovered through a stale owner.
		unsubscribeDesktopStatsService?.();
		for (const view of overlays) { view.handleInput("q"); view.dispose(); }
		overlays.clear();
	});
}
