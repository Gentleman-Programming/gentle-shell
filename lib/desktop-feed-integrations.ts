import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText } from "./terminal-theme.ts";

export const PANEL_INTEGRATIONS_EVENT = "gentle:desktop:panel-integrations";
export const PANEL_INTEGRATIONS_REQUEST = "gentle:desktop:panel-integrations:request";
export const PANEL_INTEGRATION_KEYS = ["engram", "mcp-health"] as const;
export type PanelIntegrationRow = { key: typeof PANEL_INTEGRATION_KEYS[number]; text: string };

export function panelStatusText(text: string): string {
	return sanitizeTerminalText(text.replace(/[\r\n\t]/g, " ")).replace(/ +/g, " ").trim();
}

/** All Pi UI contexts write to the footer's map. Compare only the approved entries. */
export function observePanelIntegrations(
	events: ExtensionAPI["events"],
	sessionId: string,
	getStatuses: () => ReadonlyMap<string, string>,
) {
	type Rows = Partial<Record<PanelIntegrationRow["key"], string>>;
	let rows: Rows = {};
	let pending = false;
	let disposed = false;
	const publish = (value: Rows) => {
		try { events.emit(PANEL_INTEGRATIONS_EVENT, { sessionId, rows: value }); }
		catch { /* The optional desktop observer must not affect the TUI. */ }
	};
	const observe = (force = false) => {
		if (disposed) return;
		const statuses = getStatuses();
		if (!force && PANEL_INTEGRATION_KEYS.every((key) => rows[key] === statuses.get(key))) return;
		rows = {};
		for (const key of PANEL_INTEGRATION_KEYS) {
			const text = statuses.get(key);
			if (text !== undefined) rows[key] = text;
		}
		if (pending) return;
		pending = true;
		// Paint never calls an event subscriber. The feed schedules its normal flush.
		queueMicrotask(() => {
			pending = false;
			if (!disposed) publish(rows);
		});
	};
	// Both the feed and the footer may start first. Replay to a matching request.
	const unsubscribe = events.on(PANEL_INTEGRATIONS_REQUEST, (id) => { if (id === sessionId) observe(true); });
	observe();
	return {
		observe,
		dispose() {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			if (Object.keys(rows).length || pending) publish({});
		},
	};
}
