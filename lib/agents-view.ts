import { Key, matchesKey, truncateToWidth, visibleWidth, type Component, type KeybindingsManager, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { measureAgentsViewLayout, type AgentsViewLayout } from "./agents-view-layout.ts";
import { HOVER_ROLE, paintHoverable } from "./shell-hover.ts";
import { emptyThread, isFinished, TASK_STATUS, THREAD_ITEM, type TaskRecord, type TaskStore, type TaskThread, type ThreadItem } from "./agents-protocol.ts";
import { expandableTool, renderThreadItem, type AgentsThreadTheme } from "./agents-thread-view.ts";
import { cardContent } from "./card-content-policy.ts";
import { cardStyle } from "./shell-card.ts";
import { formatElapsed } from "./agents-widget.ts";
import { createNativePointerScope, type NativePointerRegion } from "./native-pointer-region.ts";
import { formatCost, formatTokens } from "./shell-bar.ts";
import { PresenceCursor, readActivity, type Header, type Target } from "./orchestrator-presence.ts";

// Gentle Agents overlay: tasks on the left, the selected task's thread on
// the right. Only the selected task is subscribed, thread items are rendered
// once each (they are immutable until replaced), and the viewport shows the
// tail unless the human scrolls up. Current scope contains direct live children;
// all sessions is a presence directory, not a history browser. Remote activity
// is presentation-only and never enters the local TaskStore.

export interface AgentsViewTheme extends AgentsThreadTheme {}

export const VIEW_SCOPE = {
	SESSION: "session",
	ALL: "all",
} as const;

export type ViewScope = (typeof VIEW_SCOPE)[keyof typeof VIEW_SCOPE];

export interface AgentsViewDeps {
	theme: AgentsViewTheme;
	rows: number | (() => number);
	store: TaskStore;
	sessionId?: string;
	presence?: { profile: string; target?: Readonly<Target> };
	/** The keybindings pi injects into a ctx.ui.custom component: the overlay matches and words its rebindable toggles through them. */
	keybindings: Pick<KeybindingsManager, "matches" | "getKeys">;
	now(): number;
	onCancel(task: TaskRecord): void;
	canCancel?(task: TaskRecord): boolean;
	isLocalTask?(task: TaskRecord): boolean;
	onOpen(task: TaskRecord): void;
	onClose(): void;
	requestRender(): void;
}

const ROLE = {
	FRAME: "border",
	TITLE: "customMessageLabel",
	SELECTED: "accent",
	HOVER: HOVER_ROLE,
	NAME: "text",
	NAME_IDLE: "muted",
	META: "dim",
	KEY: "accent",
	KEY_TEXT: "dim",
	EMPTY: "dim",
} as const;

const GLYPH: Record<string, string> = {
	[TASK_STATUS.QUEUED]: "○",
	[TASK_STATUS.RUNNING]: "◐",
	[TASK_STATUS.WAITING]: "?",
	[TASK_STATUS.COMPLETED]: "✓",
	[TASK_STATUS.FAILED]: "✗",
	[TASK_STATUS.CANCELLED]: "–",
	[TASK_STATUS.TIMED_OUT]: "✗",
};
const GLYPH_ROLE: Record<string, string> = {
	[TASK_STATUS.QUEUED]: "muted",
	[TASK_STATUS.RUNNING]: "accent",
	[TASK_STATUS.WAITING]: "warning",
	[TASK_STATUS.COMPLETED]: "success",
	[TASK_STATUS.FAILED]: "error",
	[TASK_STATUS.CANCELLED]: "dim",
	[TASK_STATUS.TIMED_OUT]: "error",
};
const MAX_FINISHED_PER_SESSION = 200;
const SCOPE_LABEL: Record<ViewScope, string> = { [VIEW_SCOPE.SESSION]: "this session", [VIEW_SCOPE.ALL]: "all sessions" };
const SCOPE_KEY: Record<ViewScope, string> = { [VIEW_SCOPE.SESSION]: "all sessions", [VIEW_SCOPE.ALL]: "this session" };
const EMPTY_LIST = "no tasks yet";
const EMPTY_THREAD = "waiting for the first event";
const FOLLOW_BUTTON = "[ Follow ]";
const OPEN_BUTTON = "[ Open session ]";
const CLOSE_BUTTON = "[× Close]";
// At the 60-cell split boundary these four controls fit before any hints.
const STOP_BUTTON = "[Stop]";
const SCOPE_BUTTON = "[Scope]";
// A visible scrollbar needs its own column beside the transcript, with one
// blank column between the content and the track.
const SCROLLBAR_MIN_WIDTH = 14;
const SCROLLBAR_TRACK = "│";
const SCROLLBAR_THUMB = "┃";
// The theme tokens track and thumb paint through, the main context's
// scrollbar's own, with the roles pi falls back to for a theme without them.
const SCROLLBAR_ROLE = {
	TRACK: { token: "scrollbarTrack", fallback: "muted" },
	THUMB: { token: "scrollbarThumb", fallback: "text" },
} as const;
// Pi's rebindable actions the overlay shares with the main transcript.
const TOOLS_EXPAND_ACTION = "app.tools.expand";
const THINKING_TOGGLE_ACTION = "app.thinking.toggle";
// Startup visibility defaults, per the user's decision: the overlay opens with
// thinking hidden (one label row per reasoning block) and tool output collapsed
// to its preview. These live in code, with no customize entry.
const DEFAULT_SHOW_THINKING = false;
const DEFAULT_EXPAND_TOOL_OUTPUT = false;
const KEYS = [
	["j/k", "task"],
	["ctrl+j/k", "scroll"],
	["f", "follow"],
	["o", "open session"],
	["esc", "back"],
	["q", "close"],
] as const;
const EDGE_KEYS = [
	["ctrl+home", "top"],
	["ctrl+end", "bottom"],
] as const;

const EMPTY_COMPONENT: Component = {
	render: () => [],
	invalidate() {},
};

interface PointerButtonLayout {
	x: number;
	width: number;
}

// The transcript scrollbar: one column whose rows 1..rows-1 are the track,
// with the total line count captured when the frame was rendered.
interface PointerScrollbar {
	x: number;
	top: number;
	rows: number;
	total: number;
}

interface PointerLayout extends AgentsViewLayout {
	narrowView: "list" | "details";
	sourceHeight?: number;
	closeButton?: PointerButtonLayout;
	modeButton?: PointerButtonLayout;
	scrollbar?: PointerScrollbar;
	actions?: Array<PointerButtonLayout & { region: NativePointerRegion }>;
}

interface SessionGroup {
	id: string;
	sessionId: string | undefined;
	label?: string;
	tasks: TaskRecord[];
}

type VisibleRow =
	| { id: string; kind: "heading"; group: SessionGroup }
	| { id: string; kind: "task"; group: SessionGroup; task: TaskRecord };

function rule(length: number): string {
	return "─".repeat(Math.max(0, length));
}

// An action's key text in the words of pi's keyText, which reads the global
// manager instead of the injected one: every key joined by "/", alt named
// option on macOS (keybinding-hints.js formatKeyText, not exported by pi).
function keyLabel(keybindings: AgentsViewDeps["keybindings"], action: typeof TOOLS_EXPAND_ACTION | typeof THINKING_TOGGLE_ACTION): string {
	return keybindings.getKeys(action).map((key) => key.split("+").map((part) => (process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part)).join("+")).join("/");
}

function fit(text: string, width: number): string {
	const clipped = truncateToWidth(text, width, "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

// Deep equality over presence thread items: validated JSON payloads, so only
// plain objects, arrays, strings, booleans, and null appear. Used to keep the
// prior item object (and its WeakMap render cache entry) when polled content
// is render-equivalent at the same position.
function sameItemValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	if (keys.length !== Object.keys(right).length) return false;
	return keys.every((key) => Object.hasOwn(right, key) && sameItemValue(left[key], right[key]));
}

export function taskHeader(task: TaskRecord, now: number): string {
	// #2180: the winning profile layer is shown right after the model it supplied;
	// records without one render exactly as before.
	const parts = [task.agent, task.status, task.model, ...(task.modelSource === undefined ? [] : [task.modelSource]), task.tokens > 0 ? formatTokens(task.tokens) : "", task.cost > 0 ? formatCost(task.cost) : "", task.startedAt === null ? "" : formatElapsed((task.endedAt ?? now) - task.startedAt)];
	return parts.filter((part) => part.length > 0).join(" · ");
}

// Track and thumb read the theme's scrollbar tokens, the ones the main
// context's scrollbar reads; a theme from a pi without them throws for an
// unknown token, so they fall back to the roles pi itself uses then.
function paintScrollbar(theme: AgentsViewTheme, role: { token: string; fallback: string }, glyph: string): string {
	try {
		return theme.fg(role.token, glyph);
	} catch {
		return theme.fg(role.fallback, glyph);
	}
}

export class AgentsView {
	private readonly deps: AgentsViewDeps;
	private tasks: TaskRecord[] = [];
	private selectedId: string | undefined;
	private hoveredId: string | undefined;
	private narrowView: "list" | "details" = "list";
	private narrowGroup: string | undefined;
	private groupCursor: string | undefined;
	private footerPage = 0;
	private readonly actionRegions = new Map<string, NativePointerRegion>();
	private readonly expanded = new Map<string, boolean>();
	private readonly observedActiveGroups = new Set<string>();
	private listScroll = 0;
	private readonly manualListOffsets = new Map<string, number>();
	private scope: ViewScope;
	private scroll = 0;
	private follow = true;
	private readonly pointerScope = createNativePointerScope();
	private readonly taskRegions = new Map<number, NativePointerRegion>();
	private readonly listRegion: NativePointerRegion;
	private readonly threadRegion: NativePointerRegion;
	private readonly followRegion: NativePointerRegion;
	private readonly openRegion: NativePointerRegion;
	private readonly closeRegion: NativePointerRegion;
	private readonly modeRegion: NativePointerRegion;
	private hoveredControl: "follow" | "open" | "close" | "mode" | undefined;
	private pointerLayout: PointerLayout | undefined;
	// Keyboard input has no terminal width, so retain its last rendered width
	// independently from disposable pointer hit geometry.
	private lastRenderedWidth: number | undefined;
	private closed = false;
	private unsubscribeTask: (() => void) | undefined;
	private subscribedTaskId: string | undefined;
	private readonly unsubscribeSummary: () => void;
	// One entry per rendered item: its rows under `layout` (width and card
	// preferences) and `state` (the item's own visibility), and whether a tool
	// card has content to expand, which depends on the layout alone. A changed
	// layout drops the entry; a changed state re-renders that item only, so a
	// click or a global toggle never re-renders unchanged text.
	private cache = new WeakMap<ThreadItem, { layout: string; state?: boolean; rows?: string[]; expandable?: boolean }>();
	private showThinking = DEFAULT_SHOW_THINKING;
	private showToolOutput = DEFAULT_EXPAND_TOOL_OUTPUT;
	// Per-tool expansions (callId to that card's state) that outrank the global
	// showToolOutput until the tools toggle resets them.
	private readonly toolOverrides = new Map<string, Map<string, boolean>>();
	// Per-thinking-block visibility, keyed `thinking:<task id>:<position>`: the
	// position counts an item from the start of its untrimmed thread, so another
	// task's block never shares a key and front retention never moves one. It
	// outranks the global showThinking until the thinking toggle resets it.
	private readonly thinkingOverrides = new Map<string, boolean>();
	// Transcript click hit-testing: one entry per rendered thread line — a tool
	// card by callId or a thinking block by its override key — and the window
	// start body row r>=1 maps to (flat line start + r - 1).
	private threadRowCards: Array<{ callId: string } | { thinking: string } | undefined> = [];
	private threadRowStart = 0;
	private lastThreadLines = 0;
	private scrollbarDrag: { grab: number; y: number; scroll: number; onThumb: boolean } | undefined;
	private peers: SessionGroup[] = [];
	private remoteThreads = new Map<string, TaskThread>();
	private presenceCursor?: PresenceCursor;
	private presenceTimer?: ReturnType<typeof setTimeout>;

	// One directory page or one pinned activity per turn; yield between reads.
	// Keep the previous directory until a traversal completes, avoiding page flicker.
	private refreshPresence(): void {
		const source = this.deps.presence;
		if (!source || this.closed) return;
		const groups: SessionGroup[] = [];
		const threads = new Map<string, TaskThread>();
		const seen = new Set<string>();
		let pending: Header[] = [];
		let overflow = true;
		const step = () => {
			if (this.closed) return;
			try {
				if (pending.length) {
					const header = pending.shift()!;
					const id = `${header.sessionHash}:${header.incarnation}`;
					if (!seen.has(id) && header.incarnation !== source.target?.incarnation) {
						seen.add(id);
						const { activity, unavailable } = readActivity(source.profile, header);
						const tasks = (activity?.tasks ?? []).filter(({ summary }) => !isFinished(summary.status as TaskRecord["status"])).map(({ summary, thread }) => {
							const task: TaskRecord = { ...summary, id: `peer:${id}:${summary.id}`, parentSessionId: id,
								status: summary.status as TaskRecord["status"], mode: "background", prompt: "", cwd: "",
								thinking: undefined, sessionPath: null, error: null, result: null, lastStep: "", turns: 0, toolCalls: 0, tokens: 0, cost: 0 };
							const prior = this.remoteThreads.get(task.id);
							threads.set(task.id, { ...emptyThread(), ...thread,
								items: thread.items.map((item, index) => {
									// Sanitize before equality: presence tool items carry no invocation
									// args, so compare against the stored sanitized form.
									const sanitized = item.kind === "tool" ? { ...item, args: {} } : item;
									const previous = prior?.items[index];
									// Reuse the prior object when content is render-equivalent at the same
									// position of the untrimmed thread, so the WeakMap render cache hits;
									// any delta keeps a fresh identity. Front retention moves every surviving
									// item to another index, so a changed dropped count is a changed
									// position: an identically worded block that slid into the slot of a
									// revealed peer must not inherit the rows cached under that peer.
									const samePosition = prior?.dropped === thread.dropped;
									return samePosition && previous !== undefined && sameItemValue(previous, sanitized) ? previous : sanitized;
								}) as ThreadItem[] });
							return task;
						});
						groups.push({ id, sessionId: id, label: `${header.label}${unavailable ? " · unavailable" : ""}`, tasks });
					}
				} else if (overflow) {
					this.presenceCursor ??= new PresenceCursor(source.profile);
					const page = this.presenceCursor.next();
					pending = page.entries.filter((entry) => entry.recent);
					overflow = page.overflow;
				} else {
					this.peers = groups;
					this.remoteThreads = threads;
					this.refreshTasks();
					this.clearFooterLayout();
					this.deps.requestRender();
					this.stopPresenceRefresh();
					this.presenceTimer = setTimeout(() => this.refreshPresence(), 1000);
					this.presenceTimer.unref();
					return;
				}
			} catch {
				this.peers = [];
				this.remoteThreads.clear();
				this.refreshTasks();
				this.clearFooterLayout();
				this.deps.requestRender();
				this.stopPresenceRefresh();
				this.presenceTimer = setTimeout(() => this.refreshPresence(), 1000);
				this.presenceTimer.unref();
				return;
			}
			this.presenceTimer = setTimeout(step, 0);
			this.presenceTimer.unref();
		};
		step();
	}

	private stopPresenceRefresh(): void {
		clearTimeout(this.presenceTimer);
		this.presenceCursor?.close();
		this.presenceCursor = undefined;
	}

	constructor(deps: AgentsViewDeps) {
		this.deps = deps;
		this.scope = VIEW_SCOPE.SESSION;
		this.listRegion = this.pointerScope.wrap(EMPTY_COMPONENT, {
			onWheel: (event) => this.wheelList(event),
		});
		this.threadRegion = this.pointerScope.wrap(EMPTY_COMPONENT, {
			onWheel: (event) => this.wheelThread(event),
		});
		this.followRegion = this.pointerScope.wrap(EMPTY_COMPONENT, {
			onHover: () => this.hoverControl("follow"),
			onLeave: () => this.clearHoveredControl("follow"),
			onClick: (event) => this.clickFollow(event),
		});
		this.openRegion = this.pointerScope.wrap(EMPTY_COMPONENT, {
			onHover: () => this.hoverControl("open"),
			onLeave: () => this.clearHoveredControl("open"),
			onClick: (event) => this.clickOpen(event),
		});
		this.closeRegion = this.pointerScope.wrap(EMPTY_COMPONENT, {
			onHover: () => this.hoverControl("close"),
			onLeave: () => this.clearHoveredControl("close"),
			onClick: (event) => this.clickClose(event),
		});
		this.modeRegion = this.pointerScope.wrap(EMPTY_COMPONENT, {
			onHover: () => this.hoverControl("mode"),
			onLeave: () => this.clearHoveredControl("mode"),
			onClick: (event) => this.clickMode(event),
		});
		this.refreshTasks();
		this.unsubscribeSummary = deps.store.subscribeSummary(() => {
			this.clearFooterLayout();
			this.refreshTasks();
			this.deps.requestRender();
		});
		this.subscribeSelected();
		this.refreshPresence();
	}

	dispose(): void {
		this.closed = true;
		this.scrollbarDrag = undefined;
		this.stopPresenceRefresh();
		this.pointerLayout = undefined;
		this.pointerScope.dispose();
		this.unsubscribeTask?.();
		this.unsubscribeTask = undefined;
		this.subscribedTaskId = undefined;
		this.unsubscribeSummary();
	}

	mouseObserver(): ReturnType<typeof this.pointerScope.createMouseObserver> {
		return this.pointerScope.createMouseObserver(() => this.deps.requestRender());
	}

	selectedTask(): TaskRecord | undefined {
		return this.tasks.find((task) => `task:${task.id}` === this.selectedId);
	}

	handleInput(data: string): void {
		if (this.closed) return;
		if (data === "q") return this.close();
		if (matchesKey(data, Key.escape)) return this.back();
		// The main transcript's toggles, through pi's rebindable actions.
		const keybindings = this.deps.keybindings;
		if (keybindings.matches(data, THINKING_TOGGLE_ACTION)) return this.toggleThinking();
		if (keybindings.matches(data, TOOLS_EXPAND_ACTION)) return this.toggleToolOutput();
		// Plain Home and End scroll only a transcript on screen; the narrow list
		// view leaves them alone.
		const thread = this.threadArea(this.layout()) !== undefined;
		if (matchesKey(data, Key.ctrl("home")) || (thread && matchesKey(data, Key.home))) return this.scrollToStart();
		if (matchesKey(data, Key.ctrl("end")) || (thread && matchesKey(data, Key.end))) return this.scrollToEnd();
		if (data === "F" && !this.isNarrow()) {
			this.setNarrowView(this.narrowView === "list" ? "details" : "list");
			return;
		}
		if ((data === "\t" || matchesKey(data, Key.enter)) && this.isNarrow()) {
			if (this.narrowView === "details") this.back();
			else this.activate();
			return;
		}
		const rows = this.visibleRows();
		const selected = this.selectedRow(rows);
		const task = this.actionableTask();
		const index = selected ? rows.findIndex((row) => row.id === selected.id) : -1;
		if (this.narrowView === "details" && (data === "j" || data === "k" || matchesKey(data, Key.down) || matchesKey(data, Key.up))) {
			this.scrollBy(data === "j" || matchesKey(data, Key.down) ? 1 : -1);
			return;
		}
		if (data === "j" || matchesKey(data, Key.down)) this.select(index + 1, rows);
		else if (data === "k" || matchesKey(data, Key.up)) this.select(index - 1, rows);
		else if (matchesKey(data, Key.left) && selected?.kind === "heading") this.setExpanded(selected.group, false);
		else if (matchesKey(data, Key.right) && selected?.kind === "heading") this.setExpanded(selected.group, true);
		else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("j"))) this.scrollBy(this.pageRows());
		else if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("k"))) this.scrollBy(-this.pageRows());
		else if (data === "f" && task) {
			this.follow = true;
			this.deps.requestRender();
		} else if (data === "a" && this.deps.sessionId !== undefined) this.toggleScope();
		else if ((data === "s" || data === "c") && task && this.canCancel(task)) this.deps.onCancel(task);
		else if ((data === "o" || matchesKey(data, Key.enter)) && task && this.canOpen(task)) this.deps.onOpen(task);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) return undefined;
		// A release ends a captured drag before any geometry check: a task update
		// during the drag clears the pointer layout, and the release may land on
		// a header control. The drag's own movement still needs the layout.
		if (event.type === "release" && this.scrollbarDrag !== undefined) {
			this.scrollbarDrag = undefined;
			this.deps.requestRender();
			return { handled: true, render: true };
		}
		const live = this.layout(event.width);
		const liveHeight = live.mode === "fallback" ? Math.min(1, live.height) : live.height;
		if (event.width !== live.width || event.height !== liveHeight) return undefined;
		const layout = this.pointerLayout;
		if (!layout || (layout.sourceHeight !== undefined && layout.sourceHeight !== live.height) || event.width !== layout.width || event.height !== layout.height || live.mode !== layout.mode || layout.narrowView !== this.narrowView || event.x < 0 || event.y < 0 || event.x >= layout.width || event.y >= layout.height) return undefined;
		const bar = layout.scrollbar;
		if (bar) {
			// A captured drag owns the pointer ahead of the header controls and keeps
			// moving the thumb even when the pointer leaves the column; without a
			// capture the pointer must land on the bar itself.
			const dragging = this.scrollbarDrag !== undefined && event.type === "drag";
			if (dragging || (event.x === bar.x && event.y > bar.top && event.y < bar.top + bar.rows)) {
				const result = this.scrollbarPointer(event, layout);
				if (result) return result;
			}
		}
		if (event.y === 0) {
			if (this.isInButton(event.x, layout.modeButton)) return this.modeRegion.handleMouse(event);
			if (this.isInButton(event.x, layout.closeButton)) return this.closeRegion.handleMouse(event);
		}
		if (event.y >= 1 && event.y < 1 + layout.bodyRows) {
			const row = event.y - 1;
			if (layout.mode === "narrow" && event.x >= layout.listX && event.x < layout.listX + layout.listWidth) {
				if (event.type === "wheel") return this.narrowView === "list" ? this.listRegion.handleMouse(event) : this.threadRegion.handleMouse(event);
				if (this.narrowView === "details") return this.clickThreadCard(event, layout, row);
				const visible = this.visibleRows()[this.listScroll + row];
				return visible ? this.taskRegion(row).handleMouse(event) : undefined;
			}
			if (layout.mode === "panes" && event.x >= layout.listX && event.x < layout.listX + layout.listWidth) {
				if (event.type === "wheel") return this.listRegion.handleMouse(event);
				const visible = this.visibleRows()[this.listScroll + row];
				return visible ? this.taskRegion(row).handleMouse(event) : undefined;
			}
			if (layout.mode === "panes" && event.x >= layout.threadX && event.x < layout.threadX + layout.threadWidth && event.type === "wheel") return this.threadRegion.handleMouse(event);
			const card = this.clickThreadCard(event, layout, row);
			if (card) return card;
		}
		if (event.y === layout.footerY) {
			for (const action of layout.actions ?? []) if (this.isInButton(event.x, action)) return action.region.handleMouse(event);
		}
		return undefined;
	}

	render(width: number): string[] {
		const layout = this.layout(width);
		this.lastRenderedWidth = layout.width;
		if (layout.width === 0 || layout.height === 0) {
			this.clearFooterLayout();
			return [];
		}
		if (layout.mode === "fallback") {
			this.clearFooterLayout();
			this.closeRegion.setDisabled(false);
			this.closeRegion.render(1);
			this.pointerLayout = { ...layout, height: 1, sourceHeight: layout.height, narrowView: this.narrowView, closeButton: { x: 0, width: 1 } };
			return ["×" + fit(" Close Agents", layout.width - 1)];
		}
		// Retained terminal rows never belong in either live scope.
		const now = this.deps.now();
		if (this.tasks.some((task) => !this.inScope(task, now))) this.refreshTasks();
		if (this.pointerLayout && (this.pointerLayout.width !== layout.width || this.pointerLayout.height !== layout.height || this.pointerLayout.mode !== layout.mode || this.pointerLayout.narrowView !== this.narrowView)) this.clearFooterLayout();
		const theme = this.deps.theme;
		const inner = layout.width - 2;
		const closeLabel = this.closeLabel(layout);
		const modeLabel = this.modeLabel(layout);
		this.closeRegion.setDisabled(closeLabel === undefined);
		this.modeRegion.setDisabled(modeLabel === undefined);
		this.followSelection(layout.bodyRows);
		const closeWidth = visibleWidth(closeLabel ?? "");
		const modeWidth = visibleWidth(modeLabel ?? "");
		const closeX = layout.width - 1 - closeWidth;
		// The transcript pane keeps one column for the scrollbar, so its text
		// renders narrower and the bar occupies the pane's last cell.
		const area = this.threadArea(layout);
		const showsScrollbar = area !== undefined && area >= SCROLLBAR_MIN_WIDTH && layout.bodyRows >= 3;
		const textWidth = area === undefined ? layout.threadWidth : this.threadTextWidth(layout, area);
		this.lastThreadLines = 0;
		const detail = area === undefined ? [] : this.threadWindow(layout.bodyRows, textWidth, area);
		this.pointerLayout = {
			...layout,
			narrowView: this.narrowView,
			closeButton: closeLabel ? { x: closeX, width: closeWidth } : undefined,
			modeButton: modeLabel ? { x: closeX - modeWidth - 1, width: modeWidth } : undefined,
			scrollbar: showsScrollbar && area !== undefined
				? { x: (layout.mode === "panes" ? layout.threadX : layout.listX) + area - 1, top: 1, rows: layout.bodyRows, total: this.lastThreadLines }
				: undefined,
		};
		this.listRegion.render(layout.listWidth);
		this.threadRegion.render(textWidth);
		if (closeLabel) this.closeRegion.render(closeWidth);
		if (modeLabel) this.modeRegion.render(modeWidth);
		const scope = this.deps.sessionId === undefined ? "" : `${SCOPE_LABEL[this.scope]} · `;
		const controlsWidth = (closeLabel ? closeWidth + 1 : 0) + (modeLabel ? modeWidth + 1 : 0);
		const title = truncateToWidth(`❀ Agents · ${scope}${this.counts()}`, Math.max(0, inner - 3 - controlsWidth), "…");
		const mode = modeLabel ? ` ${theme.fg(this.hoveredControl === "mode" ? "warning" : ROLE.KEY, modeLabel)}` : "";
		const close = closeLabel ? ` ${theme.fg(this.hoveredControl === "close" ? "warning" : ROLE.KEY, closeLabel)}` : "";
		const top = theme.fg(ROLE.FRAME, "╭─ ") + theme.fg(ROLE.TITLE, title) + theme.fg(ROLE.FRAME, ` ${rule(inner - visibleWidth(title) - 3 - controlsWidth)}`) + mode + close + theme.fg(ROLE.FRAME, "╮");
		const body: string[] = [];
		for (let row = 0; row < layout.bodyRows; row += 1) {
			// The task header row leaves the scrollbar column blank, so it spends the
			// pane's full width; only the transcript rows give up the track's columns.
			const header = row === 0 && area !== undefined;
			const track = this.pointerLayout.scrollbar === undefined || header ? "" : ` ${this.scrollbarCell(row)}`;
			const detailWidth = header ? area : textWidth;
			if (layout.mode === "panes") body.push(`${theme.fg(ROLE.FRAME, "│")} ${fit(this.taskLine(row), layout.listWidth)} ${theme.fg(ROLE.FRAME, "│")} ${fit(detail[row] ?? "", detailWidth)}${track}${theme.fg(ROLE.FRAME, "│")}`);
			else body.push(`${theme.fg(ROLE.FRAME, "│")} ${fit(this.narrowView === "list" ? this.taskLine(row) : detail[row] ?? "", detailWidth)}${track} ${theme.fg(ROLE.FRAME, "│")}`);
		}
		const keyHints = this.selectedRow()?.kind === "heading" ? [["←/→", "group"] as const, ...this.keys(layout.mode === "narrow")] : this.keys(layout.mode === "narrow");
		const keys = keyHints.map(([key, label]) => `${theme.fg(ROLE.KEY, key)} ${theme.fg(ROLE.KEY_TEXT, label)}`).join("   ");
		const footer = this.footer(keys, inner - 2);
		const keysLine = `${theme.fg(ROLE.FRAME, "│")} ${fit(footer, inner - 2)} ${theme.fg(ROLE.FRAME, "│")}`;
		return [top, ...body, keysLine, theme.fg(ROLE.FRAME, `╰${rule(inner)}╯`)];
	}

	invalidate(): void {
		this.clearFooterLayout();
	}

	private counts(): string {
		const active = this.tasks.filter((task) => !isFinished(task.status)).length;
		const finished = this.tasks.length - active;
		return `${active} active · ${finished} finished`;
	}

	private actionableTask(): TaskRecord | undefined {
		return this.directoryRoot() && this.narrowView === "list" ? undefined : this.selectedTask();
	}

	private canCancel(task: TaskRecord): boolean {
		return !this.remoteThreads.has(task.id) && !isFinished(task.status) && (this.deps.canCancel?.(task) ?? true);
	}

	private canOpen(task: TaskRecord | undefined): boolean {
		return Boolean(task?.sessionPath) && !this.remoteThreads.has(task!.id);
	}

	private keys(narrow = false): ReadonlyArray<readonly [string, string]> {
		const task = this.actionableTask();
		const details = narrow && task ? [["tab", this.narrowView === "list" ? "details" : "back"]] as const : [];
		const stop = task && this.canCancel(task) ? [["s", "Stop selected"]] as const : [];
		const scope = this.deps.sessionId === undefined ? [] : [["a", SCOPE_KEY[this.scope]]] as const;
		// The thinking toggle leads the hints, so the footer room left beside the
		// controls at 80 columns still shows it.
		return [[keyLabel(this.deps.keybindings, THINKING_TOGGLE_ACTION), "thinking"], ...KEYS.slice(0, 1), ...details, ...KEYS.slice(1, 3), ...stop, ...scope, ...KEYS.slice(3), ...EDGE_KEYS];
	}

	// A new scope reads from the top: selection, list window, and thread reset.
	private toggleScope(): void {
		this.clearFooterLayout();
		this.scope = this.scope === VIEW_SCOPE.SESSION ? VIEW_SCOPE.ALL : VIEW_SCOPE.SESSION;
		this.narrowGroup = undefined;
		this.groupCursor = undefined;
		this.manualListOffsets.clear();
		this.narrowView = "list";
		this.tasks = [];
		this.selectedId = undefined;
		this.listScroll = 0;
		this.hoveredId = undefined;
		this.scroll = 0;
		this.follow = true;
		this.refreshTasks();
		this.deps.requestRender();
	}

	private inScope(task: TaskRecord, _now: number): boolean {
		// A local task (this session's own, active or finished history) always
		// belongs; refreshTasks() is the single authority on which finished ones
		// survive its own retention cap. A remote (presence) task never keeps
		// history -- it drops out of scope the moment it finishes.
		if (task.parentSessionId === this.deps.sessionId) return true;
		return !isFinished(task.status) && this.scope === VIEW_SCOPE.ALL && this.remoteThreads.has(task.id);
	}

	private directoryRoot(): boolean {
		return this.scope === VIEW_SCOPE.ALL && this.isNarrow() && !this.narrowGroup;
	}

	// Keep the selected row inside the list window, moving the window by the
	// least amount needed; the wheel moves the same window on its own.
	private followSelection(rows: number): void {
		const manual = this.manualListOffsets.get(this.listKey());
		if (manual !== undefined) {
			this.listScroll = Math.min(manual, Math.max(0, this.visibleRows().length - rows));
			return;
		}
		const selected = this.selectedRow();
		const index = selected ? this.visibleRows().findIndex((row) => row.id === selected.id) : -1;
		if (index >= 0 && index < this.listScroll) this.listScroll = index;
		else if (index >= this.listScroll + rows) this.listScroll = index - rows + 1;
		this.listScroll = Math.max(0, Math.min(this.listScroll, Math.max(0, this.visibleRows().length - rows)));
	}

	private layout(width = this.pointerLayout?.width ?? this.lastRenderedWidth ?? 80): AgentsViewLayout {
		const rows = typeof this.deps.rows === "function" ? this.deps.rows() : this.deps.rows;
		return measureAgentsViewLayout(width, rows, this.narrowView === "details");
	}

	private listKey(): string {
		return this.isNarrow() ? this.narrowGroup ?? "root" : "panes";
	}

	private isNarrow(): boolean {
		return measureAgentsViewLayout(this.lastRenderedWidth ?? 80, 3).mode !== "panes";
	}

	private back(): void {
		if (this.narrowView === "details") this.setNarrowView("list");
		else if (this.isNarrow() && this.narrowGroup) {
			this.groupCursor = `heading:${this.narrowGroup}`;
			this.narrowGroup = undefined;
			this.listScroll = 0;
			this.clearFooterLayout();
			this.deps.requestRender();
		} else this.close();
	}

	private activate(): void {
		const selected = this.selectedRow();
		if (selected?.kind === "heading" && this.isNarrow()) {
			this.narrowGroup = selected.group.id;
			this.listScroll = 0;
			const children = this.visibleRows();
			if (!children.some((row) => row.id === this.selectedId)) this.select(0, children);
			this.clearFooterLayout();
			this.deps.requestRender();
		} else if (this.selectedTask()) this.setNarrowView("details");
	}

	private bodyRows(): number {
		return this.layout().bodyRows;
	}

	private refreshTasks(): void {
		// Finished history bypasses isLocalTask: that dep exists to keep an
		// unrelated task resolveTask pulled in on demand (e.g. `subagent_result`
		// for an id from another session) out of the live panel, never to hide
		// this session's own finished subagents -- those belong here whether
		// they were restored on resume or just finished live.
		const local = this.deps.store.list().filter((task) => task.parentSessionId === this.deps.sessionId
			&& (isFinished(task.status) || (this.deps.isLocalTask?.(task) ?? true)));
		const active = local.filter((task) => !isFinished(task.status));
		const finished = local
			.filter((task) => isFinished(task.status))
			.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
			.slice(0, MAX_FINISHED_PER_SESSION);
		this.tasks = [...active, ...finished];
		if (this.scope === VIEW_SCOPE.ALL) this.tasks.push(...this.peers.flatMap((group) => group.tasks));
		const groups = this.sessionGroups();
		const present = new Set(groups.map((group) => group.id));
		for (const id of this.observedActiveGroups) if (!present.has(id)) this.observedActiveGroups.delete(id);
		for (const group of groups) {
			if (group.tasks.some((task) => !isFinished(task.status))) this.observedActiveGroups.add(group.id);
		}
		const rows = this.allRows();
		if (this.narrowGroup && !this.sessionGroups().some((group) => group.id === this.narrowGroup)) this.narrowGroup = undefined;
		if (!this.selectedId || (!this.selectedTask() && !rows.some((row) => row.id === this.selectedId))) {
			this.selectedId = rows.find((row) => row.kind === "task")?.id ?? rows[0]?.id;
		}
		if (!this.selectedTask()) this.narrowView = "list";
		this.listScroll = Math.max(0, Math.min(this.listScroll, Math.max(0, rows.length - this.bodyRows())));
		if (this.hoveredId && !rows.some((row) => row.id === this.hoveredId)) this.hoveredId = undefined;
		this.subscribeSelected();
	}

	private sessionGroups(): SessionGroup[] {
		const groups = new Map<string, SessionGroup>();
		for (const task of this.tasks) {
			const sessionId = task.parentSessionId.trim() || undefined;
			const id = sessionId ? `session:${sessionId}` : `unknown:${task.id}`;
			const group = groups.get(id) ?? { id, sessionId, tasks: [] };
			if (!groups.has(id)) groups.set(id, group);
			group.tasks.push(task);
		}
		for (const group of groups.values()) {
			// Active tasks first (newest created), then finished ones as history
			// (newest ended first) -- a task never reorders within its own group
			// just because it finished.
			group.tasks.sort((a, b) => {
				const finishedRank = Number(isFinished(a.status)) - Number(isFinished(b.status));
				if (finishedRank !== 0) return finishedRank;
				if (isFinished(a.status)) return (b.endedAt ?? 0) - (a.endedAt ?? 0);
				return b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
			});
		}
		if (this.scope === VIEW_SCOPE.ALL) {
			const localId = `session:${this.deps.sessionId}`;
			const local = groups.get(localId) ?? { id: localId, sessionId: this.deps.sessionId, tasks: [] };
			return [local, ...this.peers];
		}
		return [...groups.values()];
	}

	private visibleRows(): VisibleRow[] {
		if (!this.isNarrow() || this.scope === VIEW_SCOPE.SESSION) return this.allRows();
		const groups = this.sessionGroups();
		if (!this.narrowGroup) return groups.map((group) => ({ id: `heading:${group.id}`, kind: "heading", group }));
		const group = groups.find((entry) => entry.id === this.narrowGroup);
		return group?.tasks.map((task) => ({ id: `task:${task.id}`, kind: "task", group, task })) ?? [];
	}

	private allRows(): VisibleRow[] {
		const rows: VisibleRow[] = [];
		for (const group of this.sessionGroups()) {
			if (this.scope === VIEW_SCOPE.ALL) rows.push({ id: `heading:${group.id}`, kind: "heading", group });
			if (this.scope === VIEW_SCOPE.SESSION || this.isExpanded(group)) {
				for (const task of group.tasks) rows.push({ id: `task:${task.id}`, kind: "task", group, task });
			}
		}
		return rows;
	}

	private selectedRow(rows = this.visibleRows()): VisibleRow | undefined {
		if (this.directoryRoot() && this.narrowView === "list") return rows.find((row) => row.id === this.groupCursor) ?? rows[0];
		return rows.find((row) => row.id === this.selectedId);
	}

	private isExpanded(group: SessionGroup): boolean {
		return this.expanded.get(group.id) ?? this.observedActiveGroups.has(group.id);
	}

	private setExpanded(group: SessionGroup, expanded: boolean): void {
		if (this.isExpanded(group) === expanded) return;
		this.expanded.set(group.id, expanded);
		if (!expanded) {
			this.selectedId = `heading:${group.id}`;
			this.narrowView = "list";
		}
		this.listScroll = Math.min(this.listScroll, Math.max(0, this.visibleRows().length - this.bodyRows()));
		this.clearFooterLayout();
		this.subscribeSelected();
		this.deps.requestRender();
	}

	private subscribeSelected(): void {
		const task = this.selectedTask();
		if (task?.id === this.subscribedTaskId) return;
		// A scrollbar grab belongs to the transcript it was pressed on: once
		// another transcript is selected, no captured drag may move it.
		this.scrollbarDrag = undefined;
		this.unsubscribeTask?.();
		this.unsubscribeTask = undefined;
		this.subscribedTaskId = task?.id;
		if (!task || this.remoteThreads.has(task.id)) return;
		this.unsubscribeTask = this.deps.store.subscribe(task.id, () => {
			this.clearFooterLayout();
			this.refreshTasks();
			this.deps.requestRender();
		});
	}

	private taskLine(row: number): string {
		const visible = this.visibleRows();
		if (visible.length === 0) return row === 0 ? this.deps.theme.fg(ROLE.EMPTY, EMPTY_LIST) : "";
		const entry = visible[this.listScroll + row];
		if (!entry) return "";
		const theme = this.deps.theme;
		this.taskRegion(row).render(this.pointerLayout?.listWidth ?? 1);
		const selected = entry.id === this.selectedRow()?.id;
		// Selection always outranks hover; the shared hover painter only
		// applies once selection is ruled out.
		const hovered = !selected && entry.id === this.hoveredId;
		const markerRole = selected ? ROLE.SELECTED : hovered ? ROLE.HOVER : undefined;
		const marker = markerRole ? theme.fg(markerRole, selected ? "▸" : "▹") : " ";
		if (entry.kind === "heading") {
			const state = this.isExpanded(entry.group) ? "▾" : "▸";
			return `${marker}${paintHoverable(theme, state, hovered, ROLE.SELECTED)} ${paintHoverable(theme, this.groupHeading(entry.group), hovered, selected ? ROLE.SELECTED : ROLE.NAME_IDLE)}`;
		}
		const task = entry.task;
		const glyph = theme.fg(GLYPH_ROLE[task.status] ?? ROLE.META, GLYPH[task.status] ?? "?");
		const name = paintHoverable(theme, `Subagent ${task.agent}`, hovered, selected ? ROLE.SELECTED : ROLE.NAME_IDLE);
		const time = task.startedAt === null ? "" : theme.fg(ROLE.META, formatElapsed((task.endedAt ?? this.deps.now()) - task.startedAt));
		return `${marker} ${theme.fg(ROLE.META, "└")} ${glyph} ${name}  ${time}`;
	}

	private groupHeading(group: SessionGroup): string {
		const count = `${group.tasks.length} ${group.tasks.length === 1 ? "Subagent" : "Subagents"}`;
		if (!this.isExpanded(group)) return `${this.groupTitle(group)} · ${count}`;
		const active = group.tasks.filter((task) => !isFinished(task.status)).length;
		return `${this.groupTitle(group)} · ${count} · ${active} active`;
	}

	private groupTitle(group: SessionGroup): string {
		if (group.label) return group.label;
		if (!group.sessionId) return "Current orchestrator";
		if (group.sessionId === this.deps.sessionId) return "Current orchestrator";
		return `Orchestrator ${group.sessionId.slice(0, 8)}`;
	}

	private threadLines(taskId: string, thread: TaskThread, width: number, publish = false): string[] {
		// Rows depend on the width and the card preferences (a /gentle:customize
		// change switches them under an item that keeps its identity), and a tool
		// card's or thinking block's rows on its own visibility as well.
		// The expand key the cards' hints name sizes their headings as well.
		const expandKey = keyLabel(this.deps.keybindings, TOOLS_EXPAND_ACTION);
		const layout = `${width}:${cardStyle()}:${cardContent()}:${expandKey}`;
		const expandedTools = this.toolOverrides.get(taskId);
		const options = { showThinking: this.showThinking, showThinkingItems: this.thinkingOverrides, showToolOutput: this.showToolOutput, expandedTools, expandKey };
		const lines: string[] = [];
		const cards: Array<{ callId: string } | { thinking: string } | undefined> = [];
		// A hidden item leaves no gap of its own behind, and main-transcript
		// blocks sit one blank row apart, never glued together.
		const push = (block: string[], card: { callId: string } | { thinking: string } | undefined): void => {
			if (block.length === 0) return;
			if (lines.length > 0) {
				lines.push("");
				cards.push(undefined);
			}
			// One row and its hit target per iteration: a block of some hundred
			// thousand rows (an expanded generic argument) overflows the call-argument
			// limit of the engine through a spread.
			for (const row of block) {
				lines.push(row);
				cards.push(card);
			}
		};
		if (thread.dropped > 0) push([this.deps.theme.fg(ROLE.META, `… ${thread.dropped} earlier items not kept`)], undefined);
		for (const [index, item] of thread.items.entries()) {
			// A thinking block's override key names its task and its position in the
			// untrimmed thread (dropped + index): another task's block at the same
			// index never shares it, and front retention, which drops items from the
			// front, leaves every surviving item's position unchanged.
			const thinkingKey = item.kind === THREAD_ITEM.THINKING ? `thinking:${taskId}:${thread.dropped + index}` : undefined;
			const state = item.kind === THREAD_ITEM.TOOL ? expandedTools?.get(item.callId) ?? this.showToolOutput
				: thinkingKey !== undefined ? this.thinkingOverrides.get(thinkingKey) ?? this.showThinking
					: undefined;
			let entry = this.cache.get(item);
			if (entry?.layout !== layout) {
				entry = { layout };
				this.cache.set(item, entry);
			}
			if (entry.rows === undefined || entry.state !== state) {
				// A thinking block resolves its own override through its key;
				// every other item shares the options.
				const itemOptions = thinkingKey === undefined ? options : { ...options, thinkingKey };
				entry.rows = renderThreadItem(item, this.deps.theme, width, itemOptions);
				entry.state = state;
			}
			// Every row of a tool card with expandable content and of every thinking block
			// is clickable, row by row; text, notes and separators stay inert.
			// The click target carries the same key the block rendered under.
			let card: { callId: string } | { thinking: string } | undefined;
			if (item.kind === THREAD_ITEM.TOOL) {
				entry.expandable ??= expandableTool(item, this.deps.theme, width, expandKey);
				if (entry.expandable) card = { callId: item.callId };
			} else if (thinkingKey !== undefined) card = { thinking: thinkingKey };
			push(entry.rows, card);
		}
		if (publish) this.threadRowCards = cards;
		return lines;
	}

	// `width` is the transcript's text width; `headerWidth` the pane's, which
	// the task header row spends whole.
	private threadWindow(rows: number, width: number, headerWidth: number): string[] {
		const task = this.selectedTask();
		if (!task) {
			// Nothing is displayed in this pane, so stale card rows must not stay clickable.
			this.threadRowCards = [];
			return [this.deps.theme.fg(ROLE.EMPTY, "Select a task to inspect its thread")];
		}
		const theme = this.deps.theme;
		const header = theme.fg(ROLE.META, truncateToWidth(taskHeader(task, this.deps.now()), headerWidth, "…"));
		const lines = this.threadLines(task.id, this.remoteThreads.get(task.id) ?? this.deps.store.thread(task.id), width, true);
		this.lastThreadLines = lines.length;
		if (lines.length === 0) return [header, theme.fg(ROLE.EMPTY, task.error ?? EMPTY_THREAD)];
		const visible = Math.max(0, rows - 1);
		const maxScroll = Math.max(0, lines.length - visible);
		if (this.follow) this.scroll = maxScroll;
		// A taller/wider presentation may clamp its window, not the saved position.
		const start = Math.min(this.scroll, maxScroll);
		// The click hit-test maps body row r>=1 to flat line start + r - 1.
		this.threadRowStart = start;
		return [header, ...lines.slice(start, start + visible)];
	}

	private select(index: number, rows = this.visibleRows(), revealSelection = true): void {
		const next = rows[Math.max(0, Math.min(rows.length - 1, index))];
		if (!next) return;
		// Keyboard movement reveals the selection; pointer activation keeps the
		// manually positioned list available for Back, even after height clamping.
		if (revealSelection) this.manualListOffsets.delete(this.listKey());
		if (this.directoryRoot()) {
			this.groupCursor = next.id;
			this.clearFooterLayout();
			this.deps.requestRender();
			return;
		}
		if (next.id === this.selectedId) return;
		this.selectedId = next.id;
		if (next.kind === "heading") this.narrowView = "list";
		this.scroll = 0;
		this.follow = true;
		this.clearFooterLayout();
		this.subscribeSelected();
		this.deps.requestRender();
	}

	// One page is the thread area: the body minus its header row.
	private pageRows(): number {
		return Math.max(1, this.bodyRows() - 1);
	}

	private scrollBy(delta: number): void {
		const task = this.selectedTask();
		const layout = this.layout();
		// Scroll limits count the rows at the width render() displays the thread
		// in: wrapped text takes more rows there than at the pane's full width.
		const area = this.threadArea(layout);
		const width = area === undefined ? layout.threadWidth : this.threadTextWidth(layout, area);
		const lines = task ? this.threadLines(task.id, this.remoteThreads.get(task.id) ?? this.deps.store.thread(task.id), width) : [];
		const maxScroll = Math.max(0, lines.length - Math.max(0, layout.bodyRows - 1));
		// A followed viewport sits at the tail whatever offset the last frame
		// painted: End and Follow re-arm it between frames, so a scroll from
		// Follow moves one delta from the tail, not from the stale offset.
		const current = this.follow ? maxScroll : this.scroll;
		// Clamp the current visible position before moving, including after resize.
		this.scroll = Math.max(0, Math.min(maxScroll, Math.min(current, maxScroll) + delta));
		// Landing on the tail re-arms follow: a wheel-down at the tail (a visual
		// no-op), PageDown to the end, and scrolling back down after reading up all
		// keep new events arriving in view; only a stop above the tail leaves follow off.
		this.follow = this.scroll >= maxScroll;
		this.deps.requestRender();
	}

	private toggleThinking(): void {
		this.showThinking = !this.showThinking;
		// The global flip reclaims every block, mirroring how pi's
		// setHideThinkingBlock clears its per-run overrides and how the tools toggle
		// resets the card overrides below.
		this.thinkingOverrides.clear();
		this.deps.requestRender();
	}

	private toggleToolOutput(): void {
		this.showToolOutput = !this.showToolOutput;
		// The global flip reclaims every card: no individual override survives,
		// so each card follows the new global state.
		this.toolOverrides.clear();
		this.deps.requestRender();
	}

	// Card overrides live under the selected task's id, so an expansion choice
	// never reaches another task's card that reuses a callId. No selected task
	// means no card to toggle, and the click path already returned.
	private taskToolOverrides(): Map<string, boolean> | undefined {
		const task = this.selectedTask();
		if (task === undefined) return undefined;
		let overrides = this.toolOverrides.get(task.id);
		if (overrides === undefined) {
			overrides = new Map();
			this.toolOverrides.set(task.id, overrides);
		}
		return overrides;
	}

	// ctrl+home/ctrl+end: the two positions every pager offers. The end re-arms
	// follow so new events keep arriving in view.
	private scrollToStart(): void {
		this.follow = false;
		this.scroll = 0;
		this.deps.requestRender();
	}

	private scrollToEnd(): void {
		this.scrollBy(Number.POSITIVE_INFINITY);
	}

	// The pane that shows the selected task's transcript, or undefined when the
	// narrow list view shows the task list instead.
	private threadArea(layout: AgentsViewLayout): number | undefined {
		if (layout.mode === "panes") return layout.threadWidth;
		return this.narrowView === "details" ? layout.listWidth : undefined;
	}

	// The transcript's text columns: the pane minus the scrollbar's track and
	// its separating blank whenever the scrollbar shows. render() paints the
	// transcript in exactly these columns and click hit-testing uses them.
	private threadTextWidth(layout: AgentsViewLayout, area: number): number {
		return area >= SCROLLBAR_MIN_WIDTH && layout.bodyRows >= 3 ? area - 2 : area;
	}

	// Track rows exclude the transcript's own header row.
	private scrollbarThumb(bar: PointerScrollbar): { start: number; size: number } {
		const track = Math.max(1, bar.rows - 1);
		const visible = Math.max(1, bar.rows - 1);
		const maxScroll = Math.max(0, bar.total - visible);
		if (maxScroll === 0) return { start: 0, size: track };
		const size = Math.max(1, Math.min(track, Math.round((track * visible) / Math.max(1, bar.total))));
		const start = Math.round((Math.min(Math.max(0, this.scroll), maxScroll) / maxScroll) * Math.max(0, track - size));
		return { start, size };
	}

	private scrollbarCell(row: number): string {
		const bar = this.pointerLayout?.scrollbar;
		const theme = this.deps.theme;
		if (!bar || row < bar.top || row > bar.rows) return " ";
		// Nothing to scroll: the whole track stays a track.
		if (bar.total <= Math.max(1, bar.rows - 1)) return paintScrollbar(theme, SCROLLBAR_ROLE.TRACK, SCROLLBAR_TRACK);
		const thumb = this.scrollbarThumb(bar);
		const index = row - bar.top;
		if (index < thumb.start || index >= thumb.start + thumb.size) return paintScrollbar(theme, SCROLLBAR_ROLE.TRACK, SCROLLBAR_TRACK);
		// The thumb keeps one colour while it is dragged, like the main context's.
		return paintScrollbar(theme, SCROLLBAR_ROLE.THUMB, SCROLLBAR_THUMB);
	}

	private scrollbarPointer(event: TuiMouseEvent, layout: PointerLayout): TuiMouseEventResult | undefined {
		const bar = layout.scrollbar;
		if (!bar) return undefined;
		// pi-tui follows a stationary press and release with a synthesized click at
		// the same cell. A track press already moved the transcript, so only a press
		// starts the drag: the click must not arm it again once the release ended it.
		if (event.type === "press") {
			if (event.button !== "left") return undefined;
			// No scroll range (the frame draws no thumb): a press there must neither
			// grab the pointer nor leave Follow, so output that later overflows keeps
			// arriving in view. A release still ends a grab that outlived the range.
			if (bar.total <= Math.max(1, bar.rows - 1)) return undefined;
			const thumb = this.scrollbarThumb(bar);
			const index = Math.max(0, Math.min(Math.max(0, bar.rows - 2), event.y - bar.top - 1));
			const onThumb = index >= thumb.start && index < thumb.start + thumb.size;
			// Grabbing the thumb keeps its offset and leaves the transcript where it
			// is: the thumb's row is a rounded position that does not map back (104
			// rows in a four-row viewport: 50 reads as index 2, which re-derives as
			// 67). The drag then moves the thumb by the pointer's displacement.
			// Grabbing the track centres the thumb on the pointer instead.
			// A resize can leave this.scroll beyond the range the frame shows, so the
			// baseline is clamped to that range: the first drag responds at once,
			// while the saved position itself is kept. The grab also leaves Follow:
			// output arriving before the drag must not move the viewport out from
			// under the baseline.
			const maxScroll = Math.max(0, bar.total - Math.max(1, bar.rows - 1));
			this.scrollbarDrag = { grab: onThumb ? index - thumb.start : Math.floor(thumb.size / 2), y: event.y, scroll: Math.min(this.scroll, maxScroll), onThumb };
			this.follow = false;
			if (!onThumb) this.scrollToPointer(bar, event.y);
			return { handled: true, capture: true, render: true };
		}
		if (event.type === "drag") {
		// Only a press on the bar arms the drag: a text-selection or
		// right-button drag that wanders into the column moves nothing.
		if (this.scrollbarDrag === undefined) return undefined;
			if (this.scrollbarDrag.onThumb) {
				const maxScroll = Math.max(0, bar.total - Math.max(1, bar.rows - 1));
				const span = Math.max(1, bar.rows - 1 - this.scrollbarThumb(bar).size);
				const moved = event.y - this.scrollbarDrag.y;
				const row = event.y - bar.top - 1;
				// A drag that reaches an end of the track lands on the scroll position
				// of that end, where the displacement alone stops short of it; a drag
				// that has not moved vertically keeps the position it grabbed.
				const end = moved === 0 ? undefined : row <= 0 ? 0 : row >= bar.rows - 2 ? maxScroll : undefined;
				this.follow = false;
				this.scroll = end ?? Math.max(0, Math.min(maxScroll, Math.round(this.scrollbarDrag.scroll + moved * maxScroll / span)));
				this.deps.requestRender();
			} else {
				this.scrollToPointer(bar, event.y);
			}
			return { handled: true, render: true };
		}
		return undefined;
	}

	private scrollToPointer(bar: PointerScrollbar, y: number): void {
		const track = Math.max(1, bar.rows - 1);
		const visible = Math.max(1, bar.rows - 1);
		const thumb = this.scrollbarThumb(bar);
		const maxScroll = Math.max(0, bar.total - visible);
		const grab = this.scrollbarDrag?.grab ?? Math.floor(thumb.size / 2);
		const start = Math.max(0, Math.min(Math.max(0, track - thumb.size), y - bar.top - 1 - grab));
		const span = Math.max(1, track - thumb.size);
		this.follow = false;
		this.scroll = maxScroll === 0 ? 0 : Math.round((start / span) * maxScroll);
		this.deps.requestRender();
	}

	private clearFooterLayout(): void {
		this.pointerLayout = undefined;
		this.hoveredControl = undefined;
		this.pointerScope.invalidate();
	}

	private footer(keys: string, width: number): string {
		const task = this.actionableTask();
		const controls = [
			{ label: FOLLOW_BUTTON, short: "Follow", region: this.followRegion, enabled: Boolean(task) },
			{ label: OPEN_BUTTON, short: "Open", region: this.openRegion, enabled: this.canOpen(task) },
		];
		if (task && this.canCancel(task)) controls.push({ label: STOP_BUTTON, short: "Stop", region: this.actionRegion("stop", () => this.handleInput("s")), enabled: true });
		if (this.deps.sessionId !== undefined) controls.push({ label: SCOPE_BUTTON, short: "Scope", region: this.actionRegion("scope", () => this.toggleScope()), enabled: true });
		for (const control of controls) control.region.setDisabled(!control.enabled);
		const required = controls.reduce((sum, control) => sum + control.label.length + 1, -1);
		const shown = required <= width ? controls : [controls[this.footerPage % controls.length]];
		const actions: NonNullable<PointerLayout["actions"]> = [];
		let text = "";
		for (const control of shown) {
			const label = required <= width ? control.label : control.short;
			if (text) text += " ";
			actions.push({ x: 2 + visibleWidth(text), width: label.length, region: control.region });
			control.region.render(label.length);
			const hovered = (control.region === this.followRegion && this.hoveredControl === "follow") || (control.region === this.openRegion && this.hoveredControl === "open");
			text += control.enabled ? paintHoverable(this.deps.theme, label, hovered, ROLE.KEY) : this.deps.theme.fg(ROLE.META, label);
		}
		if (required > width) {
			const more = this.actionRegion("more", () => {
				this.footerPage++;
				this.clearFooterLayout();
				this.deps.requestRender();
			});
			more.render(1);
			actions.push({ x: 2 + width - 1, width: 1, region: more });
			text = fit(text, width - 1) + ">";
		} else if (visibleWidth(text) + 1 < width) text += " " + truncateToWidth(keys, width - visibleWidth(text) - 1, "…");
		if (this.pointerLayout) this.pointerLayout.actions = actions;
		return text;
	}

	private actionRegion(id: string, action: () => void): NativePointerRegion {
		let region = this.actionRegions.get(id);
		if (!region) {
			region = this.pointerScope.wrap(EMPTY_COMPONENT, {
				onClick: (event) => {
					if (event.button !== "left") return undefined;
					action();
					return { handled: true, render: true };
				},
			});
			this.actionRegions.set(id, region);
		}
		return region;
	}

	private modeLabel(layout: AgentsViewLayout): string | undefined {
		if (this.narrowView === "details" || (this.isNarrow() && this.narrowGroup)) return layout.width < 24 ? "←" : "[← Back]";
		return !this.isNarrow() && this.selectedTask() ? "[F Fullscreen]" : undefined;
	}

	private closeLabel(layout: AgentsViewLayout): string | undefined {
		if (layout.mode === "fallback") return undefined;
		return layout.width < 60 ? "[×]" : CLOSE_BUTTON;
	}

	private setNarrowView(view: "list" | "details"): void {
		if (view === this.narrowView || (view === "details" && !this.selectedTask())) return;
		this.narrowView = view;
		this.clearFooterLayout();
		this.deps.requestRender();
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.stopPresenceRefresh();
		this.pointerScope.invalidate();
		this.deps.onClose();
	}

	private isInButton(x: number, button: PointerButtonLayout | undefined): boolean {
		return button !== undefined && x >= button.x && x < button.x + button.width;
	}

	private hoverControl(control: "follow" | "open" | "close" | "mode"): TuiMouseEventResult {
		if (this.hoveredControl === control) return { handled: true };
		this.hoveredControl = control;
		return { handled: true, render: true };
	}

	private clearHoveredControl(control: "follow" | "open" | "close" | "mode"): void {
		if (this.hoveredControl !== control) return;
		this.hoveredControl = undefined;
		this.deps.requestRender();
	}

	private clickFollow(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left" || !this.selectedTask()) return undefined;
		this.follow = true;
		return { handled: true, render: true };
	}

	private clickOpen(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		const task = this.selectedTask();
		if (!this.canOpen(task)) return undefined;
		this.deps.onOpen(task!);
		return { handled: true, render: true };
	}

	private clickClose(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		this.close();
		return { handled: true, render: true };
	}

	private clickMode(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		if (this.narrowView === "details" || (this.isNarrow() && this.narrowGroup)) this.back();
		else this.activate();
		return { handled: true, render: true };
	}

	private taskRegion(row: number): NativePointerRegion {
		let region = this.taskRegions.get(row);
		if (!region) {
			region = this.pointerScope.wrap(EMPTY_COMPONENT, {
				onHover: () => this.hoverTask(row),
				onLeave: () => this.clearHoveredTask(row),
				onClick: (event) => this.clickTask(row, event),
			});
			this.taskRegions.set(row, region);
		}
		return region;
	}

	private hoverTask(row: number): TuiMouseEventResult | undefined {
		const entry = this.visibleRows()[this.listScroll + row];
		if (!entry || this.hoveredId === entry.id) return { handled: true };
		this.hoveredId = entry.id;
		return { handled: true, render: true };
	}

	private clearHoveredTask(row: number): void {
		const entry = this.visibleRows()[this.listScroll + row];
		if (!entry || this.hoveredId !== entry.id) return;
		this.hoveredId = undefined;
		this.deps.requestRender();
	}

	private clickTask(row: number, event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		const entry = this.visibleRows()[this.listScroll + row];
		if (!entry) return undefined;
		if (this.isNarrow()) {
			this.select(this.listScroll + row, this.visibleRows(), false);
			this.activate();
		} else if (entry.kind === "heading") this.setExpanded(entry.group, !this.isExpanded(entry.group));
		else this.select(this.listScroll + row);
		return { handled: true, render: true };
	}

	private wheelList(event: TuiMouseEvent): TuiMouseEventResult {
		const delta = event.wheelDelta ?? 0;
		const next = Math.max(0, Math.min(Math.max(0, this.visibleRows().length - this.bodyRows()), this.listScroll + delta));
		if (next === this.listScroll) return { handled: true, render: false };
		this.listScroll = next;
		this.manualListOffsets.set(this.listKey(), next);
		this.clearFooterLayout();
		this.hoveredId = undefined;
		return { handled: true, render: true };
	}

	private wheelThread(event: TuiMouseEvent): TuiMouseEventResult {
		const delta = event.wheelDelta ?? 0;
		if (delta === 0) return { handled: true, render: false };
		this.scrollBy(delta);
		return { handled: true, render: true };
	}

	// A left click inside the transcript's text columns toggles the tool card
	// or thinking block it lands on; the scrollbar column, the frame, and
	// every non-card row stay inert exactly as before.
	private clickThreadCard(event: TuiMouseEvent, layout: AgentsViewLayout, row: number): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const area = this.threadArea(layout);
		if (area === undefined) return undefined;
		if (event.x < layout.threadX || event.x >= layout.threadX + this.threadTextWidth(layout, area)) return undefined;
		// Body row 0 is the task header line, which toggles nothing: only body
		// row r>=1 shows a transcript line, flat line start + r - 1.
		if (row <= 0) return undefined;
		const card = this.threadRowCards[this.threadRowStart + row - 1];
		if (card === undefined) return undefined;
		if ("thinking" in card) {
			const shown = this.thinkingOverrides.get(card.thinking) ?? this.showThinking;
			this.thinkingOverrides.set(card.thinking, !shown);
		} else {
			// A callId identifies a card inside one task's thread, so the choice
			// belongs to the selected task: a sibling reusing the id keeps its own
			// collapsed state.
			const overrides = this.taskToolOverrides();
			const expanded = overrides?.get(card.callId) ?? this.showToolOutput;
			overrides?.set(card.callId, !expanded);
		}
		this.deps.requestRender();
		return { handled: true, render: true };
	}
}
