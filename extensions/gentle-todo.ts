import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ScrollView, Text, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { appendSystemPromptOnce } from "../lib/append-system-prompt.ts";
import { gentlePiConfigHome } from "../lib/agent-home.ts";
import type { OrchestratorMode } from "../lib/agent-profiles.ts";
import { resolveOrchestratorMode } from "../lib/orchestrator-mode-policy.ts";
import { NativePointerRegion } from "../lib/native-pointer-region.ts";
import { placePersistedMessages, requestMessagePosition, type PersistedPlacement } from "../lib/request-context-placement.ts";
import { panelHeaderRow } from "../lib/shell-card.ts";
import { renderPanelRow } from "../lib/shell-panel.ts";
import { sidebarPart, sidebarState } from "../lib/shell-sidebar.ts";
import { invalidateSidebar } from "../lib/shell-sidebar-layout.ts";
import { loadKeymaps } from "../lib/keymaps.ts";
import {
	applyTodo,
	emptyTodo,
	renderTodoCard,
	renderTodoSection,
	todoCollapseKey,
	todoWorkSummary,
	replayTodo,
	staleTurns,
	TODO_DETAILS_KEY,
	TODO_GLYPH,
	TODO_PROGRESS_EVENT,
	TODO_TOOL_NAME,
	todoCardTone,
	TODO_CLOSED_STATE,
	todoProgress,
	todoPromptBlock,
	todoStateMessage,
	todoSummary,
	type TodoParams,
	type TodoState,
} from "../lib/shell-todo.ts";

// Gentle Todo: the task list the model keeps while it works, drawn as a
// Gentle Shell card above the editor. Three things keep it current that a
// static tool description cannot: `write` replaces the whole list in one
// call, each run's system prompt carries a byte-stable rules block while the
// open tasks reach the model as a hidden transcript message appended when the
// list changes (so list changes never invalidate the cached prompt prefix and
// requests stay append-only, gentle-shell#1662, #2195), and
// a list that goes untouched while tasks stay open is marked stale for the
// human. Long runs also receive one reminder after several tool-use turns,
// without waking the agent or changing tasks.

const WIDGET_KEY = "gentle-todo";
const STATUS_ENUM = ["pending", "in_progress", "blocked", "done", "dropped"];
const REMIND_AFTER_TOOL_TURNS = 4;
const STATE_TYPE = "gentle-todo-state";
const REMINDER_TYPE = "gentle-todo-reminder";
/** Messages this hook adds to a request and saves where that request carried them (P1b). */
const PLACED_TYPES: ReadonlySet<string> = new Set([STATE_TYPE, REMINDER_TYPE]);
const TODO_REMINDER = "The todo plan has not been reviewed during several tool-use turns. Check whether it still matches the work performed and update tasks where needed. Do not mark work done without verification.";
const TOOL_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["action"],
	properties: {
		action: { type: "string", enum: ["write", "add", "update", "clear", "list"], description: "write replaces the whole list; add appends one task; update changes one task by id; clear empties the list; list reports it." },
		tasks: {
			type: "array",
			description: "For write: the complete ordered list. Keep the id of tasks that already exist so their history survives; omit it for new ones.",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["title"],
				properties: {
					id: { type: "integer", description: "Existing task id to keep." },
					title: { type: "string", description: "Short imperative title, e.g. 'Write the parser'." },
					status: { type: "string", enum: STATUS_ENUM, description: "Defaults to pending. blocked: open but waiting on something outside the list; dropped: will not be done, on purpose." },
					note: { type: "string", description: "What is happening right now, shown while in_progress, e.g. 'writing tests'; required for blocked, naming what it waits for, e.g. 'waiting for an admin'." },
				},
			},
		},
		id: { type: "integer", description: "Task id for update." },
		title: { type: "string", description: "Title for add, or a new title for update." },
		status: { type: "string", enum: STATUS_ENUM, description: "Status for add or update." },
		note: { type: "string", description: "Note for add or update; required for blocked." },
	},
} as const;

export function todoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.GENTLE_PI_AGENTS_CHILD === "1") return false;
	const value = env.GENTLE_PI_TODO?.trim().toLowerCase();
	return !(value === "0" || value === "false" || value === "off");
}

// The collapse key moved to lib/shell-todo.ts so the rail's key hints can read it.
export { todoCollapseKey } from "../lib/shell-todo.ts";

type PlacedMessage = { role: "custom"; customType: string; content: string; display: false; details: PersistedPlacement; timestamp: number };

const MOMENTUM_WINDOW_MS = 10 * 60_000;
const WAIT_TOOLS = new Set(["ask_user_question", "ask_user_choice", "subagent_run", "subagent_continue", "bash_background", "monitor"]);
const REASSESS = "Gentle Momentum: Reassess the open todo work once against the original request. This grants no new authority. Respect stops, denials, consent, explicit limits, pending decisions and waits for launched work. If the pause was intentional or the plan is stale, stop. Only continue clearly authorized, actionable work; never repeat an attempt without new evidence.";

interface TodoSession {
	state: TodoState;
	momentum: boolean;
	reassessment?: { initial: TodoState; expires: number; userDelivered: boolean };
	turn: number;
	/** Separate from the existing run-based card freshness. */
	toolTurnsSinceWrite: number;
	reminded: boolean;
	wroteThisTurn: boolean;
	collapsed: boolean;
	/** A finished list stays on screen for the turn it finished in, then clears. */
	clearOnNextTurn: boolean;
	/** The last state snapshot sent to the transcript. */
	lastSent: string | undefined;
	/** A snapshot queued during the current turn; Pi appends it at turn_end. */
	pending: string | undefined;
	/** Request copies of messages saved during the current turn, repeated by a retry until Pi appends them. */
	placed: PlacedMessage[];
	ui: ExtensionContext["ui"] | undefined;
	host: { requestRender(): void } | undefined;
	tui: TUI | undefined;
	/** Resolve the visible host when the key is pressed, not when it renders. */
	scrollTodo?: (lines: number) => void;
}

function sessionKey(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId() ?? "";
}

/**
 * The session's orchestrator mode, so the rules block tells a full delegation
 * session to delegate a small task instead of doing it. Never throws: a profile
 * store that cannot answer leaves today's organic block.
 */
function todoOrchestratorMode(ctx: ExtensionContext, env: NodeJS.ProcessEnv): OrchestratorMode {
	try {
		return resolveOrchestratorMode({ cwd: ctx.cwd, configHome: gentlePiConfigHome(env), sessionId: ctx.sessionManager?.getSessionId?.(), env }).mode;
	} catch {
		return "organic";
	}
}

export default function gentleTodo(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
	if (!todoEnabled(env)) return;
	const sessions = new Map<string, TodoSession>();
	const collapseKey = todoCollapseKey(env, loadKeymaps(env).bindings);

	const session = (ctx: ExtensionContext): TodoSession => {
		const key = sessionKey(ctx);
		let current = sessions.get(key);
		if (!current) {
			current = { state: emptyTodo(), momentum: true, turn: 0, toolTurnsSinceWrite: 0, reminded: false, wroteThisTurn: false, collapsed: false, clearOnNextTurn: false, lastSent: undefined, pending: undefined, placed: [], ui: undefined, host: undefined, tui: undefined };
			sessions.set(key, current);
		}
		return current;
	};

	pi.registerCommand?.("gentle:momentum", {
		description: "Reassess unfinished todo work once per user prompt (on|off|status; default on)",
		async handler(args, ctx) {
			const current = session(ctx);
			const action = args.trim();
			if (action === "on" || action === "off") {
				current.momentum = action === "on";
				if (!current.momentum) current.reassessment = undefined;
			} else if (action !== "status") {
				ctx.ui.notify("Usage: /gentle:momentum on|off|status", "warning");
				return;
			}
			ctx.ui.notify(`Gentle Momentum: ${current.momentum ? "on" : "off"}`, "info");
		},
	});

	const disarm = (ctx: ExtensionContext) => { session(ctx).reassessment = undefined; };
	pi.on("agent_settled", (_, ctx) => disarm(ctx));
	pi.on("session_tree", (_, ctx) => disarm(ctx));
	pi.on("ui_prompt_start", (_, ctx) => disarm(ctx));
	pi.on("message_start", ({ message }, ctx) => {
		if (message.role !== "user") return;
		const run = session(ctx).reassessment;
		if (!run) return;
		if (run.userDelivered) disarm(ctx); // Steering or follow-up supersedes the plan.
		else run.userDelivered = true;
	});

	pi.on("agent_before_settle", (event, ctx) => {
		const current = session(ctx);
		const run = current.reassessment;
		if (!run) return;
		// Consume the first boundary even when another handler owns recovery.
		current.reassessment = undefined;
		if (!run.userDelivered || Date.now() >= run.expires || event.continue || event.outcome !== "completed" ||
			ctx.signal?.aborted || ctx.hasPendingMessages() || event.context.pendingMessages.length) return;
		// Pi can persist our hidden request messages after the reply at turn_end.
		const last = event.context.contextMessages.findLast(message =>
			message.role !== "custom" || message.display !== false || !PLACED_TYPES.has(message.customType));
		if (last?.role !== "assistant" || last.stopReason !== "stop" || last.endTurn === false) return;
		const initial = new Map(run.initial.tasks.map(task => [task.id, task.status]));
		const progressed = current.state.tasks.some(task => {
			const before = initial.get(task.id);
			return (before === undefined && (task.status === "pending" || task.status === "in_progress")) ||
				(before === "pending" && task.status === "in_progress");
		});
		if (!progressed || current.state.tasks.some(task => task.status === "blocked")) return;
		return {
			entries: [...event.entries, { type: "custom_message", customType: "gentle-momentum", content: REASSESS, display: true }],
			continue: true,
		};
	});

	// While the agent streams, Pi appends this hidden message at turn_end, after
	// the tool results and before the next model request; it never starts a turn.
	const persistState = (current: TodoSession, state: string, details?: PersistedPlacement) => {
		if (!pi.sendMessage) return;
		pi.sendMessage({ customType: STATE_TYPE, content: state, display: false, ...(details ? { details } : {}) }, { triggerTurn: false });
		current.lastSent = state;
		current.pending = state;
	};

	const toggle = (current: TodoSession) => {
		current.collapsed = !current.collapsed;
		if (current.tui) invalidateSidebar(current.tui);
		current.host?.requestRender();
	};

	const todoCard = (current: TodoSession, theme: Parameters<typeof renderTodoCard>[1], spacer: boolean): Component & { dispose(): void; digest(): string; scrollBy(lines: number): void; surface?: "panel"; summary?(): ReturnType<typeof todoWorkSummary> } => {
		let hovered = false;
		let body: string[] = [];
		let collapsed = current.collapsed;
		// Widgets are measured as leaves, so native layout cannot assign this
		// body a viewport. Use native scroll state and explicitly slice its lines
		// while keeping the collapse header and card footer outside the viewport.
		const scroll = new ScrollView({ render: () => body, invalidate() {} }, { follow: "none", overscroll: "contain" });
		const scrollBy = (lines: number) => {
			if (current.collapsed) return;
			scroll.scrollBy(lines);
			if (current.tui) invalidateSidebar(current.tui);
			current.host?.requestRender();
		};
		// The row the rendered card draws its header on: 0 for the outlined
		// frame, 1 below the float panel's top padding row.
		let headerRow = 0;
		const card: Component = {
			render(width: number) {
				const stale = staleTurns(current.state, current.turn);
				// The fullscreen rail draws a panel section (header row, task rows, no
				// closing rule); the bottom widget keeps the card with its chrome.
				let head: string[];
				let foot: string[];
				if (spacer) {
					headerRow = panelHeaderRow(theme, width, todoCardTone(stale));
					const lines = renderTodoCard(current.state, theme, width, {
						collapsed: current.collapsed,
						staleTurns: stale,
						collapseKey,
						hovered,
						scrollable: true,
					});
					const bodyStart = headerRow === 1 ? 3 : 1;
					head = lines.slice(0, bodyStart);
					body = lines.slice(bodyStart, -1);
					foot = lines.slice(-1);
				} else {
					headerRow = 0;
					const section = renderTodoSection(current.state, theme, width, { collapsed: current.collapsed, staleTurns: stale, hovered, ...(collapseKey ? { collapseKey } : {}) });
					head = section.header ? [section.header] : [];
					body = section.body;
					foot = [];
				}
				if (collapsed !== current.collapsed) {
					collapsed = current.collapsed;
					scroll.scrollToStart();
				}
				// At most one third of the screen, capped at 16 rows. Read height
				// on every render so a mobile resize immediately releases chat space.
				const terminalRows = current.tui?.terminal?.rows ?? 48;
				const height = Math.min(16, Math.floor(terminalRows / 3));
				if (head.length === 0) return [];
				const overflow = !current.collapsed && head.length + body.length + foot.length + Number(spacer) > height;
				const room = Math.max(1, height - head.length - foot.length - Number(spacer) - Number(overflow));
				scroll.updateLayout(body.length, current.collapsed ? body.length : room, () => current.host?.requestRender());
				const visible = scroll.render(width).slice(scroll.scrollTop, scroll.scrollTop + scroll.viewportHeight);
				const output = [...head, ...visible, ...foot];
				if (overflow) {
					const position = `↑↓ ${scroll.scrollTop + 1}–${scroll.scrollTop + visible.length}/${body.length} · alt+shift+↑/↓`;
					output.push(spacer ? theme.fg("muted", truncateToWidth(position, width)) : renderPanelRow(width, theme.fg("muted", position)));
				}
				return spacer && output.length > 0 ? [...output, ""] : output;
			},
			invalidate() {
				hovered = false;
			},
		};
		const region = new NativePointerRegion(card, {
			onHover(event) {
				// The region spans the whole card, but only the header row is the
				// clickable control, so a move elsewhere in the card clears hover
				// exactly like leaving the region entirely would.
				const next = event.y === headerRow;
				if (next === hovered) return { handled: true };
				hovered = next;
				return { handled: true, render: true };
			},
			onLeave() {
				if (!hovered) return;
				hovered = false;
				current.host?.requestRender();
			},
			onClick(event) {
				if (event.button !== "left" || event.y !== headerRow) return undefined;
				toggle(current);
				return { handled: true, render: true };
			},
			onWheel(event) {
				if (current.collapsed || body.length <= scroll.viewportHeight) return undefined;
				scrollBy(event.wheelDelta ?? 0);
				return { handled: true, render: true };
			},
		});
		return {
			scrollBy,
			// Sidebar caches must observe height-only resizes and local viewport
			// changes, even when terminal width and task content stay the same.
			...(spacer ? {} : { surface: "panel" as const, summary: () => todoWorkSummary(current.state, theme) }),
			digest: () => JSON.stringify([current.tui?.terminal?.rows, current.collapsed, current.turn, hovered, scroll.scrollTop]),
			render: (width) => region.render(width),
			handleMouse: (event) => region.handleMouse(event),
			invalidate: () => region.invalidate(),
			dispose: () => region.dispose(),
		};
	};

	const show = (current: TodoSession) => {
		if (current.tui) invalidateSidebar(current.tui);
		if (!current.ui) return;
		if (current.state.tasks.length === 0) {
			current.scrollTodo = undefined;
			current.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const snapshot = current;
		current.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			snapshot.host = tui;
			snapshot.tui = tui;
			const bottom = todoCard(snapshot, theme, true);
			const rail = todoCard(snapshot, theme, false);
			snapshot.scrollTodo = (lines) => {
				// Cached rail lines do not re-render when a narrow→wide resize
				// restores the sidebar. Select ownership from the live layout.
				const state = tui.terminal ? sidebarState(tui) : undefined;
				(state?.active && state.ownsHost?.() ? rail : bottom).scrollBy(lines);
			};
			return sidebarPart(tui, "todo", bottom, rail);
		});
	};

	pi.registerTool({
		name: TODO_TOOL_NAME,
		renderShell: "self",
		label: "Todo",
		description: "Plan and track multi-step work. Use write to set the whole list, update to move one task, add for a new one, clear to reset, list to read it back.",
		promptSnippet: "Track multi-step work; rewrite the whole list as the plan changes",
		promptGuidelines: [
			"Use todo only for large tracked work or when the user asks for one; small tasks need none.",
			"Mark a task in_progress before starting it and done right after finishing it; keep exactly one task in_progress.",
			"Prefer write with the complete list whenever the plan changes; keep ids of tasks that already exist.",
			"Never mark a task done while tests fail or the work is partial; add a task for the blocker instead.",
			"Mark a task blocked with a note naming what it waits for only when that is outside the list (a person, another team, an authorization); a prerequisite in the list is ordering, so keep the task pending. Return it to pending once the condition holds.",
			"When the plan changes, mark tasks it made obsolete dropped, never done; dropped tasks no longer count as open.",
		],
		parameters: TOOL_PARAMETERS,
		executionMode: "sequential",
		renderCall(args, theme) {
			const params = args as TodoParams;
			return new Text(theme.fg("toolTitle", `${TODO_GLYPH} todo · ${params.action}`), 0, 0);
		},
		renderResult(result, options, theme) {
			const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
			return new Text(options.expanded ? text : theme.fg("muted", text.split("\n")[0] ?? ""), 0, 0);
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const current = session(ctx);
			const result = applyTodo(current.state, params as TodoParams, current.turn);
			if (result.error) {
				// Todo validation errors are returned in details, not as failed executions.
				disarm(ctx);
			} else {
				current.state = result.state;
				current.clearOnNextTurn = false;
				if (params.action !== "list") {
					current.toolTurnsSinceWrite = 0;
					current.reminded = false;
					current.wroteThisTurn = true;
					// A closed list persists the closing marker, so the last open
					// snapshot in the transcript never reads as current work.
					const state = todoStateMessage(current.state) ?? (current.lastSent === undefined ? undefined : TODO_CLOSED_STATE);
					if (state !== undefined && state !== current.lastSent) persistState(current, state);
					pi.events?.emit(TODO_PROGRESS_EVENT, todoProgress(current.state, ctx.sessionManager.getSessionId()));
				}
				if (current.tui) invalidateSidebar(current.tui);
			}
			return {
				content: [{ type: "text", text: result.text }],
				details: { [TODO_DETAILS_KEY]: result.state, ...(result.error ? { error: result.error } : {}) },
			};
		},
	});

	if (collapseKey) {
		pi.registerShortcut(collapseKey as Parameters<ExtensionAPI["registerShortcut"]>[0], {
			description: "Collapse or expand the todo list",
			handler: async (ctx) => {
				toggle(session(ctx));
			},
		});
	}

	// Pi binds ctrl+shift+up/down to prompt navigation (tui.altScreen.*Prompt) and
	// alt+up/down to dequeue and model reordering; alt+shift+up/down are free.
	for (const [key, lines] of [["alt+shift+up", -3], ["alt+shift+down", 3]] as const) {
		pi.registerShortcut(key, {
			description: `Scroll the Todo list ${lines < 0 ? "up" : "down"}`,
			handler: async (ctx) => session(ctx).scrollTodo?.(lines),
		});
	}

	pi.on("session_start", (_event, ctx) => {
		const current = session(ctx);
		current.momentum = true;
		current.reassessment = undefined;
		// A list that was already finished when the session was left is history,
		// not work: it would otherwise sit on screen until two more turns pass.
		const replayed = replayTodo(ctx.sessionManager.getBranch());
		current.state = replayed.tasks.length > 0 && todoSummary(replayed).open === 0 ? { ...replayed, tasks: [] } : replayed;
		current.turn = ctx.sessionManager.getBranch().filter((entry) => (entry as { type?: string }).type === "message" && (entry as { message?: { role?: string } }).message?.role === "user").length;
		current.toolTurnsSinceWrite = 0;
		current.reminded = false;
		current.wroteThisTurn = false;
		current.lastSent = undefined;
		current.pending = undefined;
		current.placed = [];
		current.ui = ctx.hasUI ? ctx.ui : undefined;
		show(current);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		sessions.delete(sessionKey(ctx));
	});

	pi.on("before_agent_start", (event, ctx) => {
		const current = session(ctx);
		// Match session replay's user-message clock; custom wakes still receive the rules below.
		if (event.messageType !== "custom") current.turn += 1;
		if (current.tui) invalidateSidebar(current.tui);
		if (current.clearOnNextTurn) {
			current.state = { ...current.state, tasks: [] };
			current.clearOnNextTurn = false;
			show(current);
		}
		// applyTodo replaces state, so this snapshot stays fixed through tool turns.
		current.reassessment = current.momentum && event.messageType === "user"
			? { initial: current.state, expires: Date.now() + MOMENTUM_WINDOW_MS, userDelivered: false }
			: undefined;
		// gentle-shell#1485: pi-claude-bridge drops a handler-returned
		// systemPrompt, so the rules block goes through appendSystemPrompt. It is
		// the same bytes on every turn, list or no list (gentle-shell#1662).
		appendSystemPromptOnce(event.systemPromptOptions, todoPromptBlock(todoOrchestratorMode(ctx, env)));
		return undefined;
	});

	pi.on("turn_end", (event, ctx) => {
		const current = session(ctx);
		// A turn containing a valid todo write is already reconciled. Failed
		// writes and list reads deliberately do not refresh this counter.
		if (!current.wroteThisTurn && event.message.role === "assistant" && event.message.content.some((part) => part.type === "toolCall")) {
			current.toolTurnsSinceWrite += 1;
		}
		current.wroteThisTurn = false;
		// Pi flushes the queued messages right after this event.
		current.pending = undefined;
		current.placed = [];
	});

	// gentle-shell#1662, #2195, P1b: providers cache the request prefix up to the
	// last message (Anthropic) or send only the delta after the previous input
	// (openai-codex), so every request must start with exactly the previous one.
	// The list is persisted when it changes. This hook adds two hidden messages:
	// the snapshot again when the transcript lacks it (compaction, branch
	// navigation, sessions recorded earlier), and the reminder. Each trails this
	// request and is saved once, but Pi appends it only when the turn ends, after
	// the reply, so it records the message it followed and is moved back there on
	// later requests (lib/request-context-placement.ts). `context_with_system`,
	// not `context`: a changed list from `context` would fold Pi's
	// mid-conversation system messages into the head.
	pi.on("context_with_system", (event, ctx) => {
		const current = session(ctx);
		const placed = placePersistedMessages(event.messages, PLACED_TYPES);
		const messages = placed ?? event.messages;
		// A retry of this request, before Pi appended what it saved: the same copies.
		const trailing: Array<(typeof messages)[number]> = current.placed.map((message) => ({ ...message }) as (typeof messages)[number]);
		const add = (customType: string, content: string, save: (details: PersistedPlacement) => void) => {
			const details = { after: requestMessagePosition([...messages, ...trailing].at(-1)), at: Date.now() };
			const message: PlacedMessage = { role: "custom", customType, content, display: false, details, timestamp: details.at };
			trailing.push({ ...message } as (typeof messages)[number]);
			if (pi.sendMessage) current.placed.push(message);
			save(details);
		};
		const last = [...messages, ...trailing].reverse().find((message) => (message as { customType?: string }).customType === STATE_TYPE) as { content?: unknown } | undefined;
		const seen = typeof last?.content === "string" ? last.content : undefined;
		const state = todoStateMessage(current.state) ?? (seen === undefined || seen === TODO_CLOSED_STATE ? undefined : TODO_CLOSED_STATE);
		if (state !== undefined && seen !== state) add(STATE_TYPE, state, (details) => persistState(current, state, details));
		const actionable = current.state.tasks.some((task) => task.status === "pending" || task.status === "in_progress");
		if (!current.reminded && current.toolTurnsSinceWrite >= REMIND_AFTER_TOOL_TURNS && actionable) {
			current.reminded = true;
			add(REMINDER_TYPE, TODO_REMINDER, (details) => pi.sendMessage?.({ customType: REMINDER_TYPE, content: TODO_REMINDER, display: false, details }, { triggerTurn: false }));
		}
		if (trailing.length === 0) return placed === undefined ? undefined : { messages };
		return { messages: [...messages, ...trailing] };
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const bareName = event.toolName.replace(/^mcp__.+?__/, "");
		if (event.isError || WAIT_TOOLS.has(bareName)) disarm(ctx);
		if (event.toolName !== TODO_TOOL_NAME) return;
		show(session(ctx));
	});

	pi.on("agent_end", (_event, ctx) => {
		const current = session(ctx);
		if (current.state.tasks.length > 0 && todoSummary(current.state).open === 0) current.clearOnNextTurn = true;
		show(current);
	});
}
