// The app that shows the canvas in a web view of its own (Gentle Shell Desktop). It puts `gentleDesignHost` in the
// page before the page's first script, and then draws the controls itself: the page hides its bar, rail and panel
// (theme-early.js sets data-host, canvas.css hides them) and keeps drawing the artboards. In a browser there is no
// host and nothing here runs.
//
// The contract, version 1. The host gives { version: 1, look: { scheme, colors }, language, send(message) }, and the
// page adds `connected` (true once the canvas runs), `paint(look)` (theme-early.js) and `receive(message)`. Another
// version is no host: the canvas keeps its own controls, as with an app that knows nothing of this.
//
// Page to host: `state`, everything the host draws, whenever any of it changes (see snapshot); and `pick`, the
// element clicked in the select tool: { slug, file, title, selector, excerpt, viewport }.
// Host to page: the keys of COMMANDS below. What a command names and the canvas does not have is ignored.

const VERSION = 1;
const ZOOM_STEP = { in: 1.25, out: 0.8 };

export function init(ctx) {
	const { win, store, i18n, actions, ui } = ctx;
	const { state } = store;
	const offered = win.gentleDesignHost;
	const host = offered && offered.version === VERSION && typeof offered.send === "function" ? offered : null;
	// Comment mode has two uses under a host: the select tool hands the element to the host, the comment tool opens the comment box.
	let selecting = false;
	// The frame with the outline of the element handed over last.
	let picked = null;
	let queued = false;
	let sent = "";

	function snapshot() {
		return {
			type: "state",
			designs: state.designs.map(({ slug, title }) => ({ slug, title })),
			slug: state.slug,
			title: state.manifest?.slug === state.slug ? state.manifest?.title ?? null : null,
			artboards: state.boards.map(({ artboard }) => ({ file: artboard.file, title: artboard.title })),
			focus: state.focus && !state.focus.system ? state.focus.artboard.file : null,
			tool: !state.commenting ? "move" : selecting ? "select" : "comment",
			zoom: Math.round(state.zoom * 100),
			size: state.size.kind,
			arrangement: state.layout?.arrangement ?? null,
			comments: state.comments.map((comment, index) => ({ id: comment.id, number: index + 1, file: comment.file, text: comment.comment, open: comment.status === "open", sent: comment.sentAt !== null })),
			activeComment: state.activeId,
			collect: state.mode === "collect",
			panel: state.panel,
			status: state.status,
		};
	}

	/** One message for all the changes of a step, and none when the host would draw the same. */
	function changed() {
		if (!state.commenting && selecting) letGo();
		if (queued) return;
		queued = true;
		win.setTimeout(() => {
			queued = false;
			const message = snapshot();
			const text = JSON.stringify(message);
			if (text === sent) return;
			sent = text;
			host.send(message);
		}, 0);
	}

	/** Leaves the select tool's element: its outline goes. */
	function clearPicked() {
		picked?.frame.contentWindow?.postMessage({ type: "gd:clear" }, "*");
		picked = null;
	}

	function letGo() {
		selecting = false;
		clearPicked();
	}

	/** The element clicked in `surface`, for the host; false when the comment box takes it. */
	function pickForHost(surface, pick) {
		if (!host || !selecting) return false;
		// An artboard's own script can post a pick too: without a click or a key of the user just before, it goes nowhere.
		if (win.navigator?.userActivation?.isActive === false) return true;
		if (picked !== surface) clearPicked();
		picked = surface;
		const { slug, artboard } = actions.ownerOf(surface);
		host.send({ type: "pick", slug, file: artboard.file, title: artboard.title, selector: pick.selector, excerpt: pick.excerpt, viewport: actions.viewportOf(surface) });
		return true;
	}

	const boardOf = (file) => state.boards.find((board) => board.artboard.file === file);

	const COMMANDS = {
		open({ slug }) {
			if (state.designs.some((design) => design.slug === slug)) actions.showDesign(slug);
		},
		/** An artboard at 100%, or all of them again with no file. */
		focus({ file }) {
			const board = boardOf(file);
			if (board) actions.enterFocus(board);
			else if (file === null) actions.exitFocus();
		},
		zoom({ to }) {
			if (state.focus) return;
			if (to === "fit") actions.showAll();
			else if (Object.hasOwn(ZOOM_STEP, to)) actions.zoomAtCenter(ZOOM_STEP[to]);
		},
		size({ size }) {
			if (["phone", "tablet", "desktop", "all"].includes(size)) actions.setSize({ kind: size });
		},
		arrange({ arrangement }) {
			if (["row", "column", "grid"].includes(arrangement)) actions.arrange(arrangement);
		},
		tool({ tool }) {
			actions.closePopover();
			clearPicked();
			selecting = tool === "select";
			actions.setCommenting(tool === "select" || tool === "comment");
			// Comment mode's hint is about the comment box.
			if (selecting) ui.setStatus("", false);
		},
		/** The host let go of the picked element: its label was sent or removed. */
		clear: clearPicked,
		implement({ file }) {
			const board = boardOf(file);
			if (board) actions.implementArtboard(board.slug, board.artboard);
		},
		panel({ open }) {
			actions.setPanel(open === true);
		},
		comment({ id }) {
			if (state.comments.some((comment) => comment.id === id)) actions.selectComment(id, { scroll: true, focusList: false });
		},
		resolve({ id, open }) {
			if (state.comments.some((comment) => comment.id === id)) actions.setCommentStatus(id, open === true ? "open" : "resolved");
		},
		collect({ on }) {
			actions.setMode(on === true ? "collect" : "send");
		},
		sendAll() {
			actions.sendAllComments();
		},
		look({ look }) {
			host.paint(look);
			actions.allBoards().flatMap(actions.surfacesOf).forEach(actions.sendColors);
		},
		language({ language }) {
			i18n.setLanguage(language);
		},
	};

	function receive(message) {
		if (message && typeof message === "object" && Object.hasOwn(COMMANDS, message.type)) COMMANDS[message.type](message);
	}

	/** Takes the host's language and starts telling it what the canvas shows. */
	function startHost() {
		if (!host) return;
		host.connected = true;
		host.receive = receive;
		i18n.setLanguage(host.language);
		store.subscribe(changed);
		changed();
	}

	return { startHost, pickForHost, hosted: () => Boolean(host) };
}
