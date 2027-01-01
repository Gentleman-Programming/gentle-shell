// The canvas theme, before the first frame: a classic script loaded synchronously in index.html's <head>
// (the canvas CSP allows no inline script), so a saved Gentleman never shows Neutral for a frame on reload.
// The same rule as canvas-theme.js's storedTheme(): only an exact "gentleman" under gentle-design:theme sets
// data-theme; anything else, or any error, leaves :root's Neutral. canvas-theme.js (startTheme) then applies
// the saved theme again and keeps it in the store: it stays the source of truth.
try {
	if (localStorage.getItem("gentle-design:theme") === "gentleman") document.documentElement.setAttribute("data-theme", "gentleman");
} catch {
	// Storage blocked or unavailable: Neutral.
}

// An app that shows the canvas (canvas-host.js) gives its own look: its page never shows the canvas's controls or
// colors, not even for a frame. paint() sets it again when the app's theme changes.
if (globalThis.gentleDesignHost?.version === 1) {
	const TOKENS = ["bg", "stage", "panel", "border", "text", "muted", "accent", "accent-text", "accent-wash", "highlight-wash", "danger", "focus", "pin", "pin-resolved", "success"];
	const root = document.documentElement;
	globalThis.gentleDesignHost.paint = (look) => {
		root.style.colorScheme = look?.scheme === "light" ? "light" : "dark";
		for (const token of TOKENS) {
			const color = look?.colors?.[token];
			if (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(color)) root.style.setProperty(`--gd-${token}`, color);
		}
	};
	root.setAttribute("data-host", "");
	globalThis.gentleDesignHost.paint(globalThis.gentleDesignHost.look);
}
