import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

// Pi registers its app keybindings as the process-wide manager at startup;
// the Agents overlay matches its toggles and words its hints through them.
// A test process has only pi-tui's own, so it installs the two app actions
// the overlay reads, at their defaults unless a test rebinds them.
export function installAppKeybindings(keys: { toolsExpand?: string; thinkingToggle?: string } = {}): KeybindingsManager {
	const manager = new KeybindingsManager({
		...TUI_KEYBINDINGS,
		"app.tools.expand": { defaultKeys: keys.toolsExpand ?? "ctrl+o", description: "Toggle tool output" },
		"app.thinking.toggle": { defaultKeys: keys.thinkingToggle ?? "ctrl+t", description: "Toggle thinking blocks" },
	} as ConstructorParameters<typeof KeybindingsManager>[0]);
	setKeybindings(manager);
	return manager;
}
