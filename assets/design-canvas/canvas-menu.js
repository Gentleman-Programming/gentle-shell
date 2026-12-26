// The shared action menu (#gd-menu): one menu at a time, built from a list of
// actions under the button that opened it, with the keyboard behavior every menu
// of the canvas shares (arrows, Home, End, Enter and Space choose, Escape and Tab
// close) and a press outside to close it. The rail's Settings uses it; the
// per-artboard menu reuses it later. The open menu lives in the store (setMenu),
// so the single-key shortcuts can stay off while it is open. A menu with its own
// element and items (the screen sizes, canvas-sizes.js) opens through openMenu and
// shares the rest: one menu at a time, closeMenu, the keys and the press outside.

export function init(ctx) {
	const { win, doc, els, store } = ctx;
	const { state } = store;

	/**
	 * An icon from the page's sprite (index.html, #gd-sprite). The sprite is an <svg>,
	 * so its namespace is the SVG one; taking it from there keeps URLs out of the code.
	 */
	function icon(name, className) {
		const namespace = els.sprite.namespaceURI;
		const svg = doc.createElementNS(namespace, "svg");
		svg.setAttribute("class", className);
		svg.setAttribute("aria-hidden", "true");
		const use = doc.createElementNS(namespace, "use");
		use.setAttribute("href", `#${name}`);
		svg.append(use);
		return svg;
	}

	/**
	 * One item of a menu. action: { label, icon?, shortcut?, disabled?, checked? }; a disabled
	 * item (nothing to act on) is announced as unavailable and choosing it does nothing. An action
	 * with `checked` (true or false) is a checkbox item, with a check mark shown while it is on;
	 * with `radio: true` too, a radio item, one of the menu's choices (Settings: the theme, the language).
	 */
	function menuItem(action) {
		const checkbox = typeof action.checked === "boolean";
		const item = doc.createElement("button");
		item.type = "button";
		item.className = "gd-menu-item";
		item.setAttribute("role", !checkbox ? "menuitem" : action.radio ? "menuitemradio" : "menuitemcheckbox");
		if (checkbox) item.setAttribute("aria-checked", String(action.checked));
		item.setAttribute("tabindex", "-1");
		if (action.icon) item.append(icon(action.icon, "gd-i gd-i-s"));
		const label = doc.createElement("span");
		label.className = "gd-menu-label";
		label.textContent = action.label;
		item.append(label);
		// A single key that does the same, shown at the end of the item.
		if (action.shortcut) {
			item.setAttribute("aria-keyshortcuts", action.shortcut);
			const key = doc.createElement("kbd");
			key.className = "gd-menu-kbd";
			key.setAttribute("aria-hidden", "true");
			key.textContent = action.shortcut;
			item.append(key);
		}
		if (checkbox) item.append(icon("i-check", "gd-i gd-i-s gd-menu-check"));
		if (action.disabled) item.setAttribute("aria-disabled", "true");
		return item;
	}

	/**
	 * Puts `menu` under `button`, inside the window; `beside` puts it right of the button
	 * instead (the rail's Settings, at the bottom left), bottom-aligned with it when there
	 * is no room below.
	 */
	function placeMenu(button, menu, beside = false) {
		const rect = button.getBoundingClientRect();
		// A fixed box without a width shrinks to the room right of its left edge: measure it where nothing narrows it.
		menu.style.left = "0px";
		const width = menu.offsetWidth;
		const height = menu.offsetHeight;
		const left = Math.max(0, Math.min(beside ? rect.left + rect.width + 8 : rect.left, win.innerWidth - width - 12));
		let top = beside ? rect.top : rect.bottom + 4;
		if (top + height > win.innerHeight - 12) top = Math.max(0, beside ? rect.top + rect.height - height : rect.top - height - 4);
		menu.style.left = `${left}px`;
		menu.style.top = `${top}px`;
	}

	/**
	 * Builds the menu from `actions` under `button`, named `label`, with focus on its first
	 * (or `last`) item; `run(button)` is what choosing an action does. `{ separator: true }`
	 * is a separator, `{ note }` a line of text the radio items of the group right before it are described by, and
	 * `{ group, actions }` a named group: its visible heading `group` names it and is no item.
	 */
	function showMenu(button, actions, label, last = false, beside = false) {
		const items = [];
		const byItem = new Map();
		// The groups built so far (each heading's id is unique), and the radio items of the last one, which a note describes.
		let groups = 0;
		let lastRadios = [];
		const build = (action) => {
			if (action.group) {
				const id = groups++ ? `gd-menu-heading-${groups}` : "gd-menu-heading";
				const group = doc.createElement("div");
				group.className = "gd-menu-group";
				group.setAttribute("role", "group");
				group.setAttribute("aria-labelledby", id);
				const heading = doc.createElement("p");
				heading.id = id;
				heading.className = "gd-menu-heading";
				// Read once, as the group's name, never as a stop of its own.
				heading.setAttribute("aria-hidden", "true");
				heading.textContent = action.group;
				const children = action.actions.map(build);
				group.append(heading, ...children);
				lastRadios = children.filter((child) => child.getAttribute?.("role") === "menuitemradio");
				return group;
			}
			if (action.separator || action.note) {
				const node = doc.createElement(action.note ? "p" : "div");
				node.className = action.note ? "gd-menu-note" : "gd-menu-separator";
				if (action.note) {
					node.id = "gd-menu-note";
					// Presentational, since a menu owns only items, groups and separators; its text still describes the radios.
					node.setAttribute("role", "none");
					node.textContent = action.note;
					// It reaches screen readers as the description of the radios it is about, since a menu owns only items, separators and groups.
					for (const radio of lastRadios) radio.setAttribute("aria-describedby", "gd-menu-note");
				} else node.setAttribute("role", "separator");
				return node;
			}
			const item = menuItem(action);
			item.addEventListener("click", () => chooseMenuItem(item));
			byItem.set(item, action);
			items.push(item);
			return item;
		};
		const nodes = actions.map(build);
		openMenu(button, els.menu, nodes, items, label, last ? items[items.length - 1] : items[0], beside, byItem);
	}

	/**
	 * Shows `root`, a menu element, filled with `nodes` under `button`, with focus on `first`;
	 * `items` are the entries the arrow keys move through. Any other open menu closes first.
	 */
	function openMenu(button, root, nodes, items, label, first, beside = false, byItem = new Map()) {
		closeMenu(false);
		root.setAttribute("aria-label", label);
		root.replaceChildren(...nodes);
		root.hidden = false;
		button.setAttribute("aria-expanded", "true");
		store.setMenu({ button, root, items, byItem });
		placeMenu(button, root, beside);
		first.focus();
	}

	/** Closes the open menu; focus goes back to its button when it was inside the menu (or `refocus`), unless `skipFocus` is set. */
	function closeMenu(refocus, skipFocus = false) {
		const open = state.menu;
		if (!open) return;
		store.setMenu(null);
		const inside = open.root.contains(doc.activeElement);
		open.root.hidden = true;
		open.root.replaceChildren();
		open.button.setAttribute("aria-expanded", "false");
		if (!skipFocus && (refocus || inside)) open.button.focus();
	}

	function chooseMenuItem(item) {
		const open = state.menu;
		const action = open && open.byItem.get(item);
		if (!action || action.disabled) return;
		// Back on the button first unless the action opts out (such as deleting the button's pin).
		closeMenu(action.refocus !== false, action.refocus === false);
		action.run(open.button);
	}

	/** A button that opens a menu: a click toggles it, the arrows open it on the first or the last item, Escape closes it. */
	function wireMenu(button, open) {
		button.addEventListener("click", () => {
			if (state.menu && state.menu.button === button) closeMenu(true);
			else open(false);
		});
		button.addEventListener("keydown", (event) => {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				open(event.key === "ArrowUp");
			} else if (event.key === "Escape" && state.menu && state.menu.button === button) {
				event.preventDefault();
				event.stopPropagation();
				closeMenu(true);
			}
		});
	}

	/** The keys the menus share: arrows, Home and End move; Escape closes with focus back on the button; Tab closes; Enter and Space choose. */
	function menuKeydown(event, items, close, choose) {
		const current = items.findIndex((item) => item.contains(event.target));
		const move = (index) => {
			event.preventDefault();
			items[(index + items.length) % items.length].focus();
		};
		if (event.key === "ArrowDown") move(current + 1);
		else if (event.key === "ArrowUp") move(current < 0 ? items.length - 1 : current - 1);
		else if (event.key === "Home") move(0);
		else if (event.key === "End") move(items.length - 1);
		else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close(true);
		} else if (event.key === "Tab") close(true);
		else if ((event.key === "Enter" || event.key === " ") && current >= 0) {
			event.preventDefault();
			choose(items[current]);
		}
	}

	els.menu.addEventListener("keydown", (event) => {
		if (state.menu && state.menu.root === els.menu) menuKeydown(event, state.menu.items, closeMenu, chooseMenuItem);
	});

	doc.addEventListener("pointerdown", (event) => {
		const open = state.menu;
		if (open && !open.root.contains(event.target) && !open.button.contains(event.target)) closeMenu(false);
	});

	return { icon, showMenu, openMenu, closeMenu, wireMenu, menuKeydown };
}
