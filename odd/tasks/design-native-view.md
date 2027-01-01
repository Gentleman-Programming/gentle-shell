# Native Design view in Gentle Shell Desktop

Objective: in the desktop app, Gentle Design is a view of the app connected to its chat, not a browser showing a local address. Spans two repositories: gentle-shell (canvas page and server) and gentle-shell-gpui (the app).
Branches: `feat/design-native-view` in both, stacked on `feat/design-canvas-smooth-reload` (23b160b04) and `feat/design-canvas-beside-chat` (ee47d84d). Delivery: `ask-on-risk`; local commits only, push and PR are the user's decision.
Test runners: gentle-shell `node --experimental-strip-types --test tests/<file>.test.ts`; gentle-shell-gpui `cargo fmt --check`, `cargo clippy -p gentle-shell-gpui --all-targets --locked -- -D warnings`, `cargo test -p gentle-shell-gpui --locked`.

## Specs

Quoted text is the user's. The rest is the proposal the user accepted in L2.

- **S1 Not a browser.** User: "No me alcanza con que el canvas se abra siendo un navegador web que abre la ip local que levanta gentle shell". A design open in the app shows no address and no browser buttons (address, copy link, reload, profile, clear data). The local server stays underneath, out of sight. Any other web page keeps its browser card unchanged.
- **S2 Native chrome.** The app draws everything around the designs, in its own theme: the bar (design picker, select mode, zoom, comments with their count, Implement) and the comments panel. The web page draws only the artboards, in the app's colors. In a browser outside the app the canvas keeps its own controls.
- **S3 Menus never blank the design.** Opening a menu of the app over the view, its own included, does not make the designs flicker or disappear on Windows, where the page is hidden today. To be solved first.
- **S4 Connected chat.** Clicking an element in a design adds it as a label in the message box of the chat that opened the design. The user writes ("hacelo más chico") and sends; the agent receives which design, artboard and element it is about. The label can be removed before sending.
- **S5 Older pairs keep working.** A desktop with a Gentle Shell without the embedded mode shows the canvas as today, and a Gentle Shell with it serves older desktops and browsers as today.

Out of scope, accepted for later (L2): direct editing of text, colors and spacing with undo.

## Tasks

- T1 (S3) Menus over the page on Windows. Route: inline. Status: code done, full suite running.
- T2 (S1, S2, S5) Canvas: embedded mode and its host contract. Route: inline. Status: done, in the commit that adds this document.
- T3 (S1, S2, S5) Desktop: Design view header and bar. Depends on T2. Route: inline.
- T4 (S2) Desktop: native comments panel. Depends on T3. Route: inline.
- T5 (S4) Element as a label in the chat composer. Depends on T2, T3. Route: inline.
- T6 (S1-S5) Live check in an isolated desktop with real designs; docs. Depends on all.

## Log

- L1 (2027-01-01) User, verbatim: "No me alcanza con que el canvas se abra siendo un navegador web que abre la ip local que levanta gentle shell.. quiero que sea como hace claude desktop con claude design en gentle shell gpui"
- L2 (2027-01-01) Proposal offered: three ways (restyle the browser; native Design view with the web page drawing only the designs; whole canvas in GPUI with one web view per design). Recommended the second, in three steps: the view, the connected chat, direct editing. User, verbatim: "dale, arrancá con la vista Design nativa y el chat conectado"
- L3 (2027-01-01) Why not one web view per design: on Windows the page is a popup above the app's window, so each one would cover the app's controls, and each costs its own memory. Designs are HTML, so a web engine has to draw them either way.
- L4 (2027-01-01) Two read-only explorations launched (desktop, canvas) because the evidence exceeds the inline budget.
- L5 (2027-01-01) T1 decision: when something covers the page, the app takes a picture of it, draws it in its place and hides the page 50 ms later. It needs no menu bounds, so it serves menus, dialogs, drags and toasts. Cutting holes in the page's window was the other way: it needs the bounds of every menu and loses the system's rounded corners. Live, with a real design: 113 samples opening and 111 closing a menu, none with neither the page nor its picture.
- L6 (2027-01-01) T2 decision: the app puts `gentleDesignHost` in the page before it loads (docs/desktop-rpc.md, Design canvas page). Checks: 495 canvas tests pass, 0 fail. Server, command and RPC tests: 85 fail in this commit and the same 85 in 23b160b04, for symlink permission on Windows. RED seen first: 8 of 9 host tests failed.
- L7 (2027-01-01) Assumption: the canvas's Settings, Quality, Tokens and partial implementations are not in S2's list, so they stay in the canvas in the browser, which the app can still open.
