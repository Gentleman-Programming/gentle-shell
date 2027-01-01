// Designs and artboards: the design list, each board's sandboxed iframe, header
// and Implement this control (with the ⋯ menu of canvas-export.js beside it),
// manifest loading, the system board, the show event and the first load.
// design/system.html, when present, is the first board of every design; it is
// kept out of state.boards so comments never apply to it.

// Every string the boards show, in English; canvas-i18n-es.js has the Spanish. Artboard titles and tradeoffs stay as written.
const TEXT = Object.freeze({
	systemTitle: "Design system",
	systemTradeoff: "Project tokens (design/system.md)",
	systemNote: "Comments apply to design artboards only. To change the system, update the project's design sources and run /gentle:design sync.",
	systemOff: "Comments off on this board",
	invalidDesign: (slug) => `${slug} (invalid design.json)`,
	frameTitle: (title) => `${title} artboard`,
	viewSystem: (title) => `View ${title} (read-only)`,
	use: (title) => `Use ${title}`,
	systemHint: "Click to view the design system",
	useHint: "Click to use this design",
	implement: "Implement this",
	implementAria: (title) => `Implement ${title} in the project`,
	confirmAria: (title) => `Confirm implementing ${title}`,
	question: "Send it to the session to implement?",
	send: "Send",
	cancel: "Cancel",
	queued: (title) => `Queued: the session will implement ${title} after its current task.`,
	sent: (title) => `Sent: the session is implementing ${title} now.`,
	notSent: (reason) => `Not sent: ${reason}`,
	error: "error",
	feature: (feature) => `Feature: ${feature}`,
	noDesigns: "No designs yet. Run /gentle:design with a brief to create one.",
	cannotShow: (slug, reason) => `Design "${slug}" cannot be shown: ${reason}`,
	invalidManifest: (slug) => `design.json for ${slug} is invalid`,
	noArtboards: "This design has no artboards yet.",
	cannotList: (reason) => `Designs cannot be listed: ${reason}`,
});

// How long a reloaded page has to say it painted before the page under it goes anyway, in ms.
const PAINT_WAIT = 1000;

export function init(ctx) {
	const { win, doc, els, store, api, ui, actions } = ctx;
	const { state } = store;
	const { base, fileUrl, getJson, postJson, isFiniteNumber } = api;
	const { setStatus, showToast } = ui;
	const T = ctx.i18n.text("boards", TEXT);
	// What relabel rewrites: each board's own labels, the empty notice shown (a function of the language) and the invalid designs' options.
	const labelers = new WeakMap();
	let emptyText = null;
	let invalidOptions = [];

	/** text: the notice, as a function so a new language writes it again. */
	function showEmpty(text) {
		actions.exitFocus();
		els.world.replaceChildren();
		store.setDesign({ boards: [] });
		actions.hideGoneInspector();
		actions.refreshChecks();
		actions.clearLayout();
		actions.renderMinimap();
		emptyText = text;
		els.empty.textContent = text();
		els.empty.hidden = false;
	}

	function renderDesignOptions(designs) {
		invalidOptions = [];
		const options = designs.map((design) => {
			const option = doc.createElement("option");
			option.value = design.slug;
			option.textContent = design.valid ? design.title : T.invalidDesign(design.slug);
			if (!design.valid) invalidOptions.push([option, design.slug]);
			return option;
		});
		els.design.replaceChildren(...options);
		store.setDesign({ designCount: designs.length, designs: Object.freeze(designs.filter((design) => design.valid)) });
		els.design.disabled = designs.length === 0 || Boolean(state.focus);
		els.designField.hidden = designs.length === 0;
		if (state.slug) els.design.value = state.slug;
	}

	/** pickLatest: with no design selected, select the most recent one (not for the system-only view). */
	async function refreshDesigns(pickLatest = true) {
		const { designs } = await getJson("api/designs");
		if (pickLatest && !state.slug && designs.length > 0) store.setDesign({ slug: designs[0].slug });
		renderDesignOptions(designs);
		return designs;
	}

	/**
	 * A board's frame or one of its size frames (canvas-sizes.js): comment mode never reaches the system board.
	 * `inspect`: Technical details is on, so the frame measures the hovered element for the token inspector.
	 * `colors`: the theme's outline colors (outlineColors), left out when they cannot be read.
	 */
	function sendMode(surface) {
		const colors = outlineColors();
		surface.frame.contentWindow?.postMessage({ type: "gd:mode", enabled: state.commenting && !actions.ownerOf(surface).system, inspect: state.technical, ...(colors ? { colors } : {}) }, "*");
	}

	/**
	 * The Comment mode outlines inside an artboard are canvas chrome, so they take the theme's colors, read from
	 * canvas.css as they apply now: the hover's border, both outlines' fill and the selected one's border. null when
	 * the page cannot compute them (no stylesheet yet): the frame keeps the colors it has.
	 */
	function outlineColors() {
		if (typeof win.getComputedStyle !== "function") return null;
		const style = win.getComputedStyle(doc.documentElement);
		const colors = { accent: style.getPropertyValue("--gd-accent").trim(), wash: style.getPropertyValue("--gd-highlight-wash").trim(), focus: style.getPropertyValue("--gd-focus").trim() };
		return Object.values(colors).every(Boolean) ? colors : null;
	}

	/** A change of theme: only the outline colors (gd:colors), so the frame's mode, outlines and inspector stay as they are. */
	function sendColors(surface) {
		const colors = outlineColors();
		if (colors) surface.frame.contentWindow?.postMessage({ type: "gd:colors", colors }, "*");
	}

	function boardUrl(board) {
		return board.system ? `${base}system.html` : fileUrl(board.slug, board.artboard.file);
	}

	function createBoard(slug, artboard, system = false) {
		const wrapper = doc.createElement("section");
		wrapper.className = system ? "gd-artboard gd-system-board" : "gd-artboard";
		const label = doc.createElement("div");
		label.className = "gd-artboard-label";
		const title = doc.createElement("h2");
		title.className = "gd-artboard-title";
		// The title and the tradeoff on the left, the buttons on the right, kept at screen size (canvas.css).
		const head = doc.createElement("div");
		head.className = "gd-artboard-head";
		const text = doc.createElement("div");
		text.className = "gd-artboard-text";
		text.append(title);
		head.append(text);
		label.append(head);
		const tradeoff = artboard.tradeoff ? doc.createElement("p") : null;
		if (tradeoff) {
			tradeoff.className = "gd-artboard-tradeoff";
			text.append(tradeoff);
		}
		// The handoff state, the chosen badge and Compare (rendered by renderHandoff) have their own row over the title.
		const handoff = doc.createElement("div");
		handoff.className = "gd-handoff";
		handoff.hidden = true;
		let boardActions = null;
		const implement = system ? null : createImplementControl(slug, artboard);
		if (implement) {
			boardActions = doc.createElement("div");
			boardActions.className = "gd-board-actions";
			boardActions.append(implement.box);
			head.append(handoff, boardActions);
		}
		const note = system ? doc.createElement("p") : null;
		if (note) {
			note.className = "gd-system-note";
			text.append(note);
		}
		const frame = doc.createElement("iframe");
		frame.className = "gd-artboard-frame";
		frame.setAttribute("sandbox", "allow-scripts");
		frame.setAttribute("referrerpolicy", "no-referrer");
		const box = doc.createElement("div");
		box.className = "gd-frame-box";
		const shield = doc.createElement("div");
		shield.className = "gd-shield";
		shield.setAttribute("role", "button");
		shield.tabIndex = 0;
		const hint = doc.createElement("span");
		hint.className = "gd-shield-hint";
		hint.setAttribute("aria-hidden", "true");
		shield.append(hint);
		let board = null;
		// Every text of the board, written again in place for a new language (the system board's title is the canvas's).
		const labelBoard = () => {
			wrapper.setAttribute("aria-label", artboard.title);
			title.textContent = artboard.title;
			if (tradeoff) tradeoff.textContent = artboard.tradeoff;
			// The overview shows one line of each.
			text.title = [artboard.title, artboard.tradeoff].filter(Boolean).join("\n");
			if (note) {
				label.title = T.systemNote;
				note.title = T.systemNote;
				note.textContent = T.systemOff;
			}
			// The frame that shows now: a reload replaced the first one (reloadSurface).
			(board?.frame ?? frame).title = T.frameTitle(artboard.title);
			shield.setAttribute("aria-label", system ? T.viewSystem(artboard.title) : T.use(artboard.title));
			hint.textContent = system ? T.systemHint : T.useHint;
			if (implement) implement.label();
		};
		labelBoard();
		const pins = doc.createElement("div");
		pins.className = "gd-pins";
		// The Overflows chip (canvas-sizes.js) on the frame.
		const flag = actions.overflowFlag();
		// The size the layout places (canvas-layout.js layoutSize): the frame at its manifest size.
		wrapper.layoutSize = { width: artboard.width, height: artboard.height };
		// rects: null until the artboard reports where each commented element is.
		// viewWidth and viewHeight: the frame's size, the manifest's or the focused screen size (canvas-focus.js).
		// overflow, sizeFrames and sizesView: the page's overflow report and the All sizes frames (canvas-sizes.js).
		// checks: the artboard's last accessibility checks, null until its frame reports them (canvas-checks.js).
		// generation: how many sizes the frame has had, which its page tags its picks with (canvas-sizes.js resized).
		// scroll: where the page last said it is scrolled (canvas-messages.js); next: the frame a reload is loading;
		// old: the one it replaced, under it until it paints.
		board = { slug, artboard, frame, wrapper, shield, pins, flag, handoff, rects: null, system, viewWidth: 0, viewHeight: 0, overflow: null, generation: 0, sizeFrames: [], sizesView: null, checks: null, scroll: null, next: null, old: null };
		labelers.set(board, labelBoard);
		actions.setFrameSize(board, artboard.width, artboard.height);
		actions.renderHandoff(board);
		// The ⋯ menu (export) sits beside Implement this; the system board has none.
		if (boardActions) boardActions.append(actions.boardMenuButton(board));
		shield.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			actions.enterFocus(board);
		});
		frame.addEventListener("load", () => boardLoaded(board));
		frame.src = boardUrl(board);
		box.append(frame, shield, pins, flag);
		wrapper.append(label, box);
		return board;
	}

	/** The board's own frame finished loading: tell its page the state; a reload of the focused artboard keeps its keyboard focus. */
	function boardLoaded(board) {
		actions.surfaceLoaded(board);
		if (state.focus === board && els.popover.hidden && (doc.activeElement === board.frame || doc.activeElement === doc.body)) board.frame.focus();
	}

	/** Sends `artboard` to the session to implement, and says what came of it. */
	async function implementArtboard(slug, artboard) {
		const reply = await postJson(`api/designs/${encodeURIComponent(slug)}/implement`, { file: artboard.file }).catch((error) => ({ ok: false, body: { error: error.message } }));
		if (reply.ok) {
			const queued = reply.body.queued === true;
			const text = queued ? T.queued(artboard.title) : T.sent(artboard.title);
			setStatus(text, false);
			showToast(text, false);
			// The server recorded it before answering; the handoffs.json change event confirms it.
			actions.noteHandoff(slug, artboard.file, queued);
		} else {
			const text = T.notSent(reply.body.reason || reply.body.error || T.error);
			setStatus(text, true);
			showToast(text, true);
		}
	}

	/** "Implement this" with an inline confirm step, and `label`, which writes its text; the system board never gets one. */
	function createImplementControl(slug, artboard) {
		const box = doc.createElement("div");
		box.className = "gd-implement";
		const start = doc.createElement("button");
		start.type = "button";
		start.className = "gd-implement-start";
		const confirm = doc.createElement("div");
		confirm.className = "gd-implement-confirm";
		confirm.setAttribute("role", "group");
		confirm.hidden = true;
		const question = doc.createElement("span");
		const yes = doc.createElement("button");
		yes.type = "button";
		yes.className = "gd-primary";
		const no = doc.createElement("button");
		no.type = "button";
		const label = () => {
			start.textContent = T.implement;
			start.setAttribute("aria-label", T.implementAria(artboard.title));
			confirm.setAttribute("aria-label", T.confirmAria(artboard.title));
			question.textContent = T.question;
			yes.textContent = T.send;
			no.textContent = T.cancel;
		};
		confirm.append(question, yes, no);
		const close = (focus) => {
			confirm.hidden = true;
			start.hidden = false;
			if (focus) start.focus();
		};
		start.addEventListener("click", () => {
			start.hidden = true;
			confirm.hidden = false;
			yes.disabled = false;
			yes.focus();
		});
		no.addEventListener("click", () => close(true));
		confirm.addEventListener("keydown", (event) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			close(true);
		});
		yes.addEventListener("click", async () => {
			yes.disabled = true;
			await implementArtboard(slug, artboard);
			close(true);
		});
		box.append(start, confirm);
		return { box, label };
	}

	function showFeature(manifest) {
		const feature = manifest && typeof manifest.feature === "string" ? manifest.feature : "";
		els.feature.textContent = feature ? T.feature(feature) : "";
		els.feature.hidden = !feature;
	}

	/** No design selected: only the system board, or the empty notice. */
	function showSystemOnly() {
		store.setDesign({ manifest: null, boards: [] });
		actions.clearLayout();
		showFeature(null);
		els.title.textContent = "Gentle Design";
		if (!state.systemBoard) {
			showEmpty(() => T.noDesigns);
			return;
		}
		els.empty.hidden = true;
		placeBoards();
		setStatus("", false);
		win.requestAnimationFrame(actions.fit);
	}

	// The latest loadManifest: an older load, of this design too, that answers after it changes nothing.
	let loads = 0;
	// The design whose boards a show asked to reload and no load has yet: a newer load that overtakes it does it.
	let reloadDue = null;

	/** Whether `artboard` of a manifest read again is the one `board` shows, so the board and its page can stay. */
	function sameArtboard(board, slug, artboard) {
		return board.slug === slug && ["file", "title", "tradeoff", "width", "height"].every((key) => board.artboard[key] === artboard[key]);
	}

	/**
	 * Shows the design's manifest, read again. An artboard whose entry did not change keeps its board, so its page
	 * does not blank; its own file's change event reloads it, or `reload` does, in case the page missed that event.
	 */
	async function loadManifest(slug, keepView, reload = false) {
		const load = ++loads;
		if (reload) reloadDue = slug;
		let manifest;
		try {
			manifest = await getJson(`api/designs/${encodeURIComponent(slug)}`);
		} catch (error) {
			if (load !== loads || slug !== state.slug) return;
			showEmpty(() => T.cannotShow(slug, error.message));
			setStatus(T.invalidManifest(slug), true);
			return;
		}
		if (load !== loads || slug !== state.slug) return;
		// Where the boards sit, before they are placed.
		const layout = await actions.readLayoutNow(slug);
		if (load !== loads || slug !== state.slug) return;
		actions.takeLayout(slug, layout);
		actions.closePopover();
		store.setDesign({ manifest });
		showFeature(manifest);
		els.title.textContent = manifest.title;
		doc.title = `${manifest.title} · Gentle Design`;
		win.history.replaceState(null, "", `${base}d/${encodeURIComponent(slug)}/`);
		if (manifest.artboards.length === 0 && !state.systemBoard) {
			showEmpty(() => T.noArtboards);
			return;
		}
		els.empty.hidden = true;
		const focusFile = state.focus && !state.focus.system ? state.focus.artboard.file : null;
		const kept = [];
		for (const artboard of manifest.artboards) kept.push(state.boards.find((board) => !kept.includes(board) && sameArtboard(board, slug, artboard)) ?? null);
		// The other boards are built again: the old ones' All sizes frames go with them (the focused one gets new ones).
		for (const board of state.boards) if (!kept.includes(board)) actions.removeSizeFrames(board);
		store.setDesign({ boards: manifest.artboards.map((artboard, index) => kept[index] ?? createBoard(slug, artboard)) });
		if (reloadDue === slug) for (const board of kept) if (board) reloadBoard(board);
		reloadDue = null;
		// A manifest reload keeps focus mode on the same artboard file while it still exists.
		if (focusFile) store.setFocus({ focus: state.boards.find((board) => board.artboard.file === focusFile) ?? state.focus });
		placeBoards();
		if (state.focus) win.requestAnimationFrame(actions.centerFocus);
		const warnings = Array.isArray(manifest.warnings) ? manifest.warnings.filter((warning) => typeof warning === "string") : [];
		// A layout error that still holds (a failed save while the layout is unsaved, a failed read) stays first.
		const layoutError = actions.layoutError();
		const notice = warnings.length > 0 ? `design.json: ${warnings.join("; ")}` : "";
		if (layoutError || notice) setStatus([layoutError, notice].filter(Boolean).join("; "), true);
		else setStatus(state.boards.length === 0 ? T.noArtboards : "", false);
		// A fitted overview still shows every artboard after one is added or removed.
		win.requestAnimationFrame(() => (keepView ? actions.refit() : actions.fit()));
		await actions.loadHandoffs();
		await actions.loadComments();
		await actions.loadParts();
	}

	/** Reloads the artboard in its own frame and in every size frame of All sizes. */
	function reloadBoard(board) {
		const url = `${boardUrl(board)}?v=${Date.now()}`;
		for (const surface of actions.surfacesOf(board)) reloadSurface(surface, url);
	}

	/**
	 * Loads `url` in a hidden frame over the surface's own, which keeps showing the old page until the new one has
	 * loaded, so a reload never blanks. Neither frame ever moves in the document: moving an iframe reloads it. The
	 * page's scroll travels in the frame's name, which inspector.js reads: the page is in place before it shows.
	 */
	function reloadSurface(surface, url) {
		surface.next?.remove();
		const next = doc.createElement("iframe");
		for (const name of ["sandbox", "referrerpolicy"]) next.setAttribute(name, surface.frame.getAttribute(name));
		next.className = `${surface.frame.className} gd-frame-next`;
		next.classList.remove("gd-frame-ready");
		next.inert = true;
		next.style.width = surface.frame.style.width;
		next.style.height = surface.frame.style.height;
		if (surface.scroll) next.name = `gd-scroll:${JSON.stringify(surface.scroll)}`;
		next.addEventListener("load", () => {
			if (surface.next === next) showNext(surface);
			if (surface.old) next.contentWindow.postMessage({ type: "gd:shown" }, "*");
			if (surface === actions.ownerOf(surface)) boardLoaded(surface);
			else actions.surfaceLoaded(surface);
		});
		surface.next = next;
		next.src = url;
		surface.frame.after(next);
	}

	/**
	 * The reloaded frame becomes the surface's, with the size and title the old one has now. The old one stays under
	 * it, out of reach, until the new page says it painted (gd:painted): loaded is not painted, above all while the
	 * other artboards, which share its process, still load.
	 */
	function showNext(surface) {
		const { frame: old, next } = surface;
		const focused = doc.activeElement === old;
		next.classList.remove("gd-frame-next");
		next.classList.add("gd-frame-ready");
		next.inert = false;
		next.title = old.title;
		next.style.width = old.style.width;
		next.style.height = old.style.height;
		surface.frame = next;
		surface.next = null;
		// Replaced before it painted: the page under it still shows.
		if (surface.old) old.remove();
		else {
			surface.old = old;
			old.inert = true;
			old.classList.add("gd-frame-old");
		}
		if (focused) next.focus();
		// A page without the inspector (a file that is gone) never answers.
		win.setTimeout(() => { if (surface.frame === next) surfacePainted(surface); }, PAINT_WAIT);
	}

	/** The page that shows painted: the one it replaced goes. */
	function surfacePainted(surface) {
		surface.old?.remove();
		surface.old = null;
		surface.frame.classList.remove("gd-frame-ready");
	}

	/**
	 * Shows `wrappers` in the world, in order. Inserting one again would reload its frame: one in place stays, and
	 * moveBefore moves the others with their page, where the browser has it.
	 */
	function showWrappers(wrappers) {
		for (const child of [...els.world.children]) if (!wrappers.includes(child)) child.remove();
		wrappers.forEach((wrapper, index) => {
			const child = els.world.children[index] ?? null;
			if (child === wrapper) return;
			if (wrapper.parentElement === els.world && typeof els.world.moveBefore === "function") els.world.moveBefore(wrapper, child);
			else els.world.insertBefore(wrapper, child);
		});
	}

	/** The system board first, then the design's artboards, each where the layout puts it. */
	function placeBoards() {
		// An open artboard menu belongs to a board this may replace.
		actions.closeBoardMenu();
		const boards = actions.allBoards();
		showWrappers(boards.map((board) => board.wrapper));
		// The token inspector's frame may be one this replaced, and Quality lists the boards placed now.
		actions.hideGoneInspector();
		actions.refreshChecks();
		actions.layoutBoards(boards);
		if (state.focus && !boards.includes(state.focus)) actions.exitFocus();
		else actions.applyFocusState();
	}

	/** Reads api/system and creates or drops the system board; true when it appeared or went away. */
	async function refreshSystem() {
		let info = null;
		try { info = await getJson("api/system"); } catch { info = null; }
		const exists = Boolean(info && info.exists === true && isFiniteNumber(info.width) && isFiniteNumber(info.height));
		if (exists === Boolean(state.systemBoard)) return false;
		if (state.systemBoard) actions.removeSizeFrames(state.systemBoard);
		// Its title and tradeoff are the canvas's, so they read in the current language.
		const artboard = exists ? { file: String(info.file), get title() { return T.systemTitle; }, get tradeoff() { return T.systemTradeoff; }, width: info.width, height: info.height } : null;
		store.setDesign({ systemBoard: artboard ? createBoard(null, artboard, true) : null });
		return true;
	}

	async function onSystemChange() {
		if (!(await refreshSystem())) {
			if (state.systemBoard) reloadBoard(state.systemBoard);
			return;
		}
		if (state.focus && !actions.allBoards().includes(state.focus)) actions.exitFocus();
		if (!state.slug) {
			showSystemOnly();
			return;
		}
		if (!state.manifest || state.manifest.slug !== state.slug) return;
		if (state.boards.length === 0 && !state.systemBoard) showEmpty(() => T.noArtboards);
		else {
			els.empty.hidden = true;
			placeBoards();
		}
	}

	els.design.addEventListener("change", () => {
		actions.exitCompare(false);
		store.setDesign({ slug: els.design.value });
		actions.hideInspector();
		// The old design's checks and ring go at once too.
		actions.refreshChecks();
		// The old design's parts go at once: loadManifest may never reach loadParts (a failed or empty design.json).
		actions.clearParts();
		loadManifest(state.slug, false);
	});

	/**
	 * The server's show event (S14): `open` while this page is connected switches it to
	 * that design (null: the system-only view) and reloads every board from the server, so
	 * a change event this page missed is caught up. The same design refreshes in place and
	 * keeps zoom, pan and focus mode on the same artboard; another design leaves focus mode
	 * first, since its artboards differ.
	 */
	async function showDesign(slug) {
		const same = slug === state.slug;
		if (!same) {
			actions.exitCompare(false);
			actions.exitFocus();
			store.setDesign({ slug });
			actions.hideInspector();
			actions.refreshChecks();
			store.setComments({ comments: [], activeId: null });
			actions.renderComments();
			// The old design's parts go with it, before the new design's parts.json is read.
			actions.clearParts();
		}
		if (!(await refreshSystem()) && state.systemBoard) reloadBoard(state.systemBoard);
		if (slug !== state.slug) return;
		try {
			await refreshDesigns(false);
		} catch (error) {
			setStatus(T.cannotList(error.message), true);
		}
		if (slug !== state.slug) return;
		if (slug === null) {
			win.history.replaceState(null, "", base);
			doc.title = "Gentle Design";
			if (!same || !state.systemBoard) showSystemOnly();
			return;
		}
		await loadManifest(slug, same, same);
	}

	async function start() {
		actions.applyView();
		await refreshSystem();
		try {
			await refreshDesigns();
		} catch (error) {
			showEmpty(() => T.cannotList(error.message));
			return;
		}
		if (!state.slug) {
			showSystemOnly();
			return;
		}
		await loadManifest(state.slug, false);
	}

	/** A new language: every board's labels in place (no frame reloads), the feature line, the empty notice and the invalid designs' names. */
	function relabel() {
		for (const board of actions.allBoards()) labelers.get(board)?.();
		showFeature(state.manifest);
		if (emptyText && !els.empty.hidden) els.empty.textContent = emptyText();
		for (const [option, slug] of invalidOptions) option.textContent = T.invalidDesign(slug);
	}

	return { refreshDesigns, implementArtboard, sendMode, sendColors, boardUrl, loadManifest, reloadBoard, surfacePainted, onSystemChange, showDesign, start, relabel };
}
