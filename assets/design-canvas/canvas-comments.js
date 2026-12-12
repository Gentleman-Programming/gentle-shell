// Comments persisted in design/<slug>/comments.json: pins on the artboards, the
// list and its filter, the send mode, Send all, the panel and Comment mode.

// Every string the comments show, in English; canvas-i18n-es.js has the Spanish. The comments themselves and file names stay as written.
const TEXT = Object.freeze({
	open: (count) => `Open (${count})`,
	resolved: (count) => `Resolved (${count})`,
	sendAll: (count) => `Send all (${count})`,
	empty: "No comments yet. Turn on Comment mode and click an element.",
	emptyOpen: "No open comments.",
	emptyResolved: "No resolved comments.",
	pin: (number, status, text) => `Comment ${number} (${status}): ${text}`,
	statuses: { open: "open", resolved: "resolved" },
	showLabel: (number, file) => `Show comment ${number} on ${file}`,
	sent: "Sent",
	notSent: "Not sent",
	detached: "Detached",
	shot: (number) => `Screenshot of comment ${number}`,
	resolve: "Resolve",
	reopen: "Reopen",
	resolveLabel: (number) => `Resolve comment ${number}`,
	reopenLabel: (number) => `Reopen comment ${number}`,
	delete: "Delete",
	deleteLabel: (number) => `Delete comment ${number}`,
	deleteComment: "Delete comment",
	pinMenu: (number) => `Comment ${number} actions`,
	deleteAll: "Delete",
	deleteAllCount: (count) => `Delete (${count})`,
	deleteAllQuestion: (count) => `Delete ${count} selected comment${count === 1 ? "" : "s"}?`,
	deleteAllQuestionMixed: (count, open, resolved) => `Delete ${count} selected comments (${open} open, ${resolved} resolved)?`,
	selectLabel: (number) => `Select comment ${number}`,
	unreadable: (slug, reason) => `comments.json for ${slug} cannot be read: ${reason}`,
	notUpdated: (reason) => `Comment not updated: ${reason}`,
	resolvedDone: "Comment resolved",
	reopenedDone: "Comment reopened",
	notDeleted: (reason) => `Comment not deleted: ${reason}`,
	deletedDone: "Comment deleted",
	deletedScreenshotFailed: (path, reason) => `Comment deleted, but screenshot ${path} could not be removed: ${reason}`,
	notDeletedAll: (reason) => `Comments not deleted: ${reason}`,
	deletedAllDone: (count) => `Deleted ${count} comment${count === 1 ? "" : "s"}`,
	deletedAllScreenshotFailedOne: (count, path, reason) => `Deleted ${count} comment${count === 1 ? "" : "s"}, but screenshot ${path} could not be removed: ${reason}`,
	deletedAllScreenshotFailedMany: (count, failed) => `Deleted ${count} comment${count === 1 ? "" : "s"}, but ${failed} screenshot${failed === 1 ? "" : "s"} could not be removed`,
	notSentAll: (reason) => `Comments not sent: ${reason}`,
	sentAll: (count) => `Sent ${count} comment${count === 1 ? "" : "s"} to the session`,
	noneUnsent: "No unsent comments",
	error: "error",
	save: "Save",
	send: "Send",
	commentMode: "Comment mode: click an element in an artboard",
	hideMarkersTitle: "Hide markers",
	showMarkersTitle: "Show markers",
});

const LIMITS = { pins: 500, batch: 500 };
const MODE_KEY = "gentle-design:send-mode";

export function init(ctx) {
	const { win, doc, els, store, api, ui, actions } = ctx;
	const { state } = store;
	const { base, getJson, postJson, isFiniteNumber } = api;
	const { setStatus } = ui;
	const T = ctx.i18n.text("comments", TEXT);

	function storedMode() {
		try {
			return win.localStorage.getItem(MODE_KEY) === "send" ? "send" : "collect";
		} catch {
			return "collect";
		}
	}

	function commentsForBoard(board) {
		return state.comments.filter((comment) => comment.file === board.artboard.file);
	}

	/** A board's frame or one of its size frames (canvas-sizes.js) locates its artboard's comments and reports where they are. */
	function sendPins(surface) {
		const pins = commentsForBoard(actions.ownerOf(surface)).slice(0, LIMITS.pins).map((comment) => ({ id: comment.id, selector: comment.selector }));
		surface.frame.contentWindow?.postMessage({ type: "gd:pins", pins }, "*");
	}

	/** Every frame of every design board: its own and, in All sizes, its size frames. */
	function eachSurface(callback) {
		for (const board of state.boards) actions.surfacesOf(board).forEach(callback);
	}

	/** Detached: the artboard is gone, or its own frame reported that the selector matches nothing. */
	function isDetached(comment) {
		const board = state.boards.find((candidate) => candidate.artboard.file === comment.file);
		if (!board) return true;
		return Boolean(board.rects && board.rects.has(comment.id) && board.rects.get(comment.id) === null);
	}

	function detachedKey() {
		return state.comments.filter(isDetached).map((comment) => comment.id).join(",");
	}

	function commentNumber(comment) {
		return state.comments.indexOf(comment) + 1;
	}

	// Comments whose delete is in flight (keyed per design slug): any re-render keeps their Delete controls disabled until the reply.
	const deleting = new Set();
	// Designs whose bulk delete is in flight, keyed by slug.
	const deletingAllSlugs = new Set();
	// Designs whose Send all is in flight, keyed by slug.
	const sendingAllSlugs = new Set();
	// Comments checked for bulk deletion across Open and Resolved in the current design.
	const selected = new Set();
	let confirmingDeleteAll = false;
	let selectedSlug = state.slug;
	let selectedFilter = state.filter;
	let deleteWarning = null;
	let deleteFailure = null;

	function deleteKey(slug, id) {
		return `${slug}\0${id}`;
	}

	function isDeleting(slug, id) {
		return Boolean(slug) && deleting.has(deleteKey(slug, id));
	}

	function isDeletingAll(slug = state.slug) {
		return Boolean(slug) && deletingAllSlugs.has(slug);
	}

	function isSendingAll(slug = state.slug) {
		return Boolean(slug) && sendingAllSlugs.has(slug);
	}

	function eligibleSelectedComments(slug = state.slug) {
		return state.comments.filter((comment) => selected.has(comment.id) && !isDeleting(slug, comment.id));
	}

	function syncSelectionContext() {
		if (state.slug !== selectedSlug) {
			deleteWarning = null;
			deleteFailure = null;
			selected.clear();
			confirmingDeleteAll = false;
			selectedSlug = state.slug;
			selectedFilter = state.filter;
			return;
		}
		if (state.filter !== selectedFilter) {
			confirmingDeleteAll = false;
			selectedFilter = state.filter;
		}
	}

	function boardForComment(id) {
		const comment = state.comments.find((candidate) => candidate.id === id);
		return comment ? state.boards.find((candidate) => candidate.artboard.file === comment.file) ?? null : null;
	}

	function clearHighlight(board, id) {
		if (!board) return;
		for (const surface of actions.surfacesOf(board)) {
			surface.frame.contentWindow?.postMessage({ type: "gd:clear", id }, "*");
		}
	}

	/** Closes the open menu when it is a pin's: its pin moved, hid or is being replaced. */
	function closePinMenu() {
		if (state.menu && state.menu.button.classList.contains("gd-pin")) actions.closeMenu(false, true);
	}

	/** The pins of one frame, at their element's position in that frame; a size frame has its own set. */
	function renderPins(surface) {
		if (state.menu && (surface.pins.contains(state.menu.button) || (state.menu.button.classList.contains("gd-pin") && !els.viewport.contains(state.menu.button)))) actions.closeMenu(false, true);
		const pins = [];
		for (const comment of commentsForBoard(actions.ownerOf(surface))) {
			const rect = surface.rects?.get(comment.id);
			// A 0x0 rect is an element that is hidden or not rendered: no pin at the artboard's corner.
			if (!rect || (rect.width === 0 && rect.height === 0)) continue;
			if (rect.x + rect.width < 0 || rect.y + rect.height < 0 || rect.x > surface.viewWidth || rect.y > surface.viewHeight) continue;
			const number = commentNumber(comment);
			const pin = doc.createElement("button");
			pin.type = "button";
			pin.className = "gd-pin";
			pin.dataset.id = comment.id;
			pin.dataset.status = comment.status;
			pin.classList.toggle("gd-pin-active", comment.id === state.activeId);
			pin.textContent = String(number);
			pin.setAttribute("aria-label", T.pin(number, T.statuses[comment.status] ?? comment.status, comment.comment));
			pin.style.left = `${Math.max(0, rect.x)}px`;
			pin.style.top = `${Math.max(0, rect.y)}px`;
			pin.addEventListener("click", (event) => {
				event.stopPropagation();
				selectComment(comment.id, { scroll: false, focusList: true });
			});
			pin.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				event.stopPropagation();
				actions.showMenu(pin, [{
					label: T.deleteComment,
					disabled: isDeletingAll(state.slug) || isDeleting(state.slug, comment.id),
					refocus: false,
					run: () => deleteComment(comment.id),
				}], T.pinMenu(number));
			});
			pins.push(pin);
		}
		const focused = surface.pins.contains(doc.activeElement) ? doc.activeElement.dataset.id : null;
		surface.pins.replaceChildren(...pins);
		if (focused) pins.find((pin) => pin.dataset.id === focused)?.focus();
	}

	function renderSendAll() {
		const unsent = state.comments.filter((comment) => comment.status === "open" && comment.sentAt === null).length;
		els.sendAll.textContent = T.sendAll(unsent);
		els.sendAll.disabled = unsent === 0 || isSendingAll(state.slug);
	}

	function renderList() {
		syncSelectionContext();
		const open = state.comments.filter((comment) => comment.status === "open");
		const resolved = state.comments.filter((comment) => comment.status === "resolved");
		els.filterOpen.textContent = T.open(open.length);
		els.filterResolved.textContent = T.resolved(resolved.length);
		els.filterOpen.setAttribute("aria-pressed", String(state.filter === "open"));
		els.filterResolved.setAttribute("aria-pressed", String(state.filter === "resolved"));
		els.countComments.textContent = String(open.length);
		renderSendAll();
		const shown = state.filter === "open" ? open : resolved;
		const commentIds = new Set(state.comments.map((comment) => comment.id));
		for (const id of [...selected]) {
			if (!commentIds.has(id)) selected.delete(id);
		}
		const deletingThisDesign = isDeletingAll(state.slug);
		const allSelectedCount = state.comments.filter((comment) => selected.has(comment.id)).length;
		const eligible = eligibleSelectedComments(state.slug);
		const eligibleOpen = eligible.filter((comment) => comment.status === "open").length;
		const eligibleResolved = eligible.filter((comment) => comment.status === "resolved").length;
		els.selectAllRow.hidden = state.comments.length === 0;
		els.selectAll.checked = state.comments.length > 0 && allSelectedCount === state.comments.length;
		els.selectAll.indeterminate = allSelectedCount > 0 && allSelectedCount < state.comments.length;
		els.selectAll.disabled = state.comments.length === 0 || deletingThisDesign;
		els.deleteAll.textContent = eligible.length > 0 ? T.deleteAllCount(eligible.length) : T.deleteAll;
		els.deleteAll.disabled = eligible.length === 0 || deletingThisDesign;
		if (eligible.length === 0) confirmingDeleteAll = false;
		els.deleteAllConfirm.hidden = !confirmingDeleteAll;
		els.deleteAllQuestion.textContent = eligible.length === 0
			? ""
			: eligibleOpen > 0 && eligibleResolved > 0
				? T.deleteAllQuestionMixed(eligible.length, eligibleOpen, eligibleResolved)
				: T.deleteAllQuestion(eligible.length);
		els.deleteAllYes.disabled = deletingThisDesign;
		els.deleteAllNo.disabled = deletingThisDesign;
		els.panelEmpty.hidden = shown.length > 0;
		els.panelEmpty.textContent = state.comments.length === 0 ? T.empty : state.filter === "open" ? T.emptyOpen : T.emptyResolved;
		const focusedSelect = els.list.contains(doc.activeElement) && doc.activeElement.classList.contains("gd-comment-select")
			? doc.activeElement.closest(".gd-comment-item")?.dataset.id ?? null
			: null;
		els.list.replaceChildren(...shown.map((comment) => {
			const item = doc.createElement("li");
			item.className = "gd-comment-item";
			item.dataset.id = comment.id;
			item.classList.toggle("gd-active", comment.id === state.activeId);
			const row = doc.createElement("div");
			row.className = "gd-comment-row";
			const select = doc.createElement("input");
			select.type = "checkbox";
			select.className = "gd-comment-select";
			select.checked = selected.has(comment.id);
			select.disabled = deletingThisDesign || isDeleting(state.slug, comment.id);
			select.setAttribute("aria-label", T.selectLabel(commentNumber(comment)));
			select.addEventListener("change", () => {
				if (select.checked) selected.add(comment.id);
				else selected.delete(comment.id);
				confirmingDeleteAll = false;
				renderList();
			});
			const show = doc.createElement("button");
			show.type = "button";
			show.className = "gd-comment-show";
			show.setAttribute("aria-label", T.showLabel(commentNumber(comment), comment.file));
			const meta = doc.createElement("span");
			meta.className = "gd-comment-meta";
			const number = doc.createElement("span");
			number.className = "gd-comment-number";
			number.textContent = `#${commentNumber(comment)}`;
			const file = doc.createElement("span");
			file.textContent = comment.file;
			meta.append(number, file);
			const badge = (text, kind) => {
				const element = doc.createElement("span");
				element.className = `gd-badge gd-badge-${kind}`;
				element.textContent = text;
				meta.append(element);
			};
			badge(comment.sentAt ? T.sent : T.notSent, comment.sentAt ? "sent" : "unsent");
			if (isDetached(comment)) badge(T.detached, "detached");
			const text = doc.createElement("span");
			text.className = "gd-comment-text";
			text.style.display = "block";
			text.textContent = comment.comment;
			show.append(meta, text);
			// The size it was made at, when not at the artboard's own size (canvas-sizes.js).
			const made = actions.viewportChip(comment.viewport);
			if (made) show.append(made);
			if (comment.screenshot) {
				const shot = doc.createElement("img");
				shot.className = "gd-comment-shot";
				shot.alt = T.shot(commentNumber(comment));
				shot.loading = "lazy";
				shot.src = `${base}api/designs/${encodeURIComponent(state.slug)}/comments/${encodeURIComponent(comment.id)}/screenshot`;
				show.append(shot);
			}
			show.addEventListener("click", () => selectComment(comment.id, { scroll: true, focusList: false }));
			row.append(select, show);
			const controls = doc.createElement("div");
			controls.className = "gd-comment-actions";
			const toggle = doc.createElement("button");
			toggle.type = "button";
			const next = comment.status === "open" ? "resolved" : "open";
			toggle.textContent = next === "resolved" ? T.resolve : T.reopen;
			toggle.setAttribute("aria-label", (next === "resolved" ? T.resolveLabel : T.reopenLabel)(commentNumber(comment)));
			toggle.addEventListener("click", () => setCommentStatus(comment.id, next));
			const remove = doc.createElement("button");
			remove.type = "button";
			remove.className = "gd-comment-delete";
			remove.textContent = T.delete;
			remove.setAttribute("aria-label", T.deleteLabel(commentNumber(comment)));
			remove.disabled = deletingThisDesign || isDeleting(state.slug, comment.id);
			remove.addEventListener("click", () => deleteComment(comment.id));
			controls.append(toggle, remove);
			item.append(row, controls);
			return item;
		}));
		if (focusedSelect) {
			const box = els.list.querySelector(`[data-id="${win.CSS.escape(focusedSelect)}"] .gd-comment-select`);
			if (box && !box.disabled) box.focus();
		}
	}

	function renderComments() {
		renderList();
		eachSurface(renderPins);
	}

	let loadToken = 0;

	function currentDeleteWarning(slug) {
		if (!deleteWarning || deleteWarning.slug !== slug) {
			deleteWarning = null;
			return null;
		}
		if (els.status.textContent !== deleteWarning.text && !els.status.textContent.startsWith(`${deleteWarning.text} (`)) {
			deleteWarning = null;
			return null;
		}
		return deleteWarning.text;
	}

	function consumeDeleteFailure(slug) {
		const pending = deleteFailure;
		deleteFailure = null;
		if (!pending || pending.slug !== slug) return null;
		if (els.status.textContent !== pending.text) return null;
		return pending.text;
	}

	function activeDeleteWarning() {
		return currentDeleteWarning(state.slug);
	}

	async function loadComments() {
		const slug = state.slug;
		if (!slug) return;
		const token = ++loadToken;
		let comments = [];
		try {
			comments = (await getJson(`api/designs/${encodeURIComponent(slug)}/comments`)).comments;
		} catch (error) {
			if (token !== loadToken || slug !== state.slug) return;
			const failure = consumeDeleteFailure(slug);
			const warning = failure ?? currentDeleteWarning(slug);
			const unreadable = T.unreadable(slug, error.message);
			setStatus(warning ? `${warning} (${unreadable})` : unreadable, true);
			return;
		}
		if (token !== loadToken || slug !== state.slug) return;
		if (deleteFailure && deleteFailure.slug === slug) deleteFailure = null;
		if (!Array.isArray(comments)) return;
		const nextIds = new Set(comments.map((comment) => comment.id));
		const vanished = state.comments
			.filter((comment) => !nextIds.has(comment.id))
			.map((comment) => [comment.id, state.boards.find((board) => board.artboard.file === comment.file) ?? null]);
		const activeGone = Boolean(state.activeId && !nextIds.has(state.activeId));
		store.setComments({ comments, ...(activeGone ? { activeId: null } : {}) });
		for (const [id, board] of vanished) clearHighlight(board, id);
		eachSurface(sendPins);
		renderComments();
	}

	function selectComment(id, options) {
		store.setComments({ activeId: id });
		renderComments();
		const comment = state.comments.find((candidate) => candidate.id === id);
		if (!comment) return;
		if (comment.status !== state.filter && options.focusList) {
			store.setComments({ filter: comment.status });
			renderList();
		}
		const board = state.boards.find((candidate) => candidate.artboard.file === comment.file);
		if (board) for (const surface of actions.surfacesOf(board)) surface.frame.contentWindow?.postMessage({ type: "gd:highlight", id }, "*");
		// A pin clicked while Quality shows brings the list back, so focus can land in it.
		if (options.focusList && state.tab !== "comments") actions.setTab("comments");
		if (options.focusList) els.list.querySelector(`[data-id="${win.CSS.escape(id)}"] .gd-comment-show`)?.focus();
		if (!options.scroll) return;
		// The focused artboard is already at 1:1; another board's comment leaves focus mode first.
		if (state.focus) {
			if (state.focus === board) return;
			actions.exitFocus();
		}
		const pin = state.markers ? board?.pins.querySelector(`[data-id="${win.CSS.escape(id)}"]`) : null;
		const target = pin ?? board?.frame;
		if (!target) return;
		const viewport = els.viewport.getBoundingClientRect();
		const rect = target.getBoundingClientRect();
		actions.panBy(viewport.left + viewport.width / 2 - (rect.left + rect.width / 2), viewport.top + viewport.height / 2 - (rect.top + rect.height / 2));
	}

	function needsViewportFocus() {
		const active = doc.activeElement;
		if (!active || active === doc.body) return true;
		if (active.isConnected === false) return true;
		if (els.deleteAllConfirm.hidden && (active === els.deleteAllYes || active === els.deleteAllNo)) return true;
		for (let node = active; node; node = node.parentElement) {
			if (node.hidden) return true;
		}
		let root = active;
		while (root.parentElement) root = root.parentElement;
		return root !== doc.documentElement && !root.id;
	}

	async function deleteComment(id) {
		const slug = state.slug;
		if (!slug || isDeletingAll(slug) || isDeleting(slug, id)) return;
		const existing = state.comments.find((comment) => comment.id === id);
		const key = deleteKey(slug, id);
		confirmingDeleteAll = false;
		deleting.add(key);
		renderComments();
		let reply;
		try {
			reply = await postJson(`api/designs/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}/delete`, {}).catch((error) => ({ ok: false, body: { error: error.message } }));
		} finally {
			deleting.delete(key);
		}
		if (slug !== state.slug) return;
		if (!reply.ok) {
			const failureText = T.notDeleted(reply.body.reason || reply.body.error || T.error);
			deleteWarning = null;
			deleteFailure = { slug, text: failureText };
			setStatus(failureText, true);
			renderComments();
			await loadComments();
			if (slug !== state.slug) return;
			if (needsViewportFocus()) els.viewport.focus();
			return;
		}
		deleteFailure = null;
		if (reply.body?.screenshotError && typeof reply.body.screenshotError.path === "string") {
			const warning = T.deletedScreenshotFailed(reply.body.screenshotError.path, reply.body.screenshotError.reason || T.error);
			deleteWarning = { slug, text: warning };
			setStatus(warning, true);
		} else {
			deleteWarning = null;
			setStatus(T.deletedDone, false);
		}
		const board = boardForComment(id) ?? (existing ? state.boards.find((candidate) => candidate.artboard.file === existing.file) ?? null : null);
		clearHighlight(board, id);
		selected.delete(id);
		const nextComments = state.comments.filter((comment) => comment.id !== id);
		store.setComments({ comments: nextComments, ...(id === state.activeId ? { activeId: null } : {}) });
		eachSurface(sendPins);
		renderComments();
		await loadComments();
		if (slug !== state.slug) return;
		if (needsViewportFocus()) els.viewport.focus();
	}

	async function deleteSelectedComments() {
		syncSelectionContext();
		const slug = state.slug;
		if (!slug || isDeletingAll(slug)) return;
		const ids = eligibleSelectedComments(slug).map((comment) => comment.id);
		if (ids.length === 0) {
			renderList();
			return;
		}
		const initialBoardById = new Map(ids.map((id) => [id, boardForComment(id)]));
		deletingAllSlugs.add(slug);
		confirmingDeleteAll = false;
		ids.forEach((id) => deleting.add(deleteKey(slug, id)));
		renderComments();
		const deletedIds = [];
		const unknownIds = [];
		const screenshotErrors = [];
		let failedReply = null;
		try {
			for (let start = 0; start < ids.length; start += LIMITS.batch) {
				const chunk = ids.slice(start, start + LIMITS.batch);
				const reply = await postJson(`api/designs/${encodeURIComponent(slug)}/comments/delete`, { ids: chunk }).catch((error) => ({ ok: false, body: { error: error.message } }));
				if (!reply.ok) {
					failedReply = reply;
					break;
				}
				const chunkDeleted = Array.isArray(reply.body?.deleted) ? reply.body.deleted : chunk;
				const chunkUnknown = Array.isArray(reply.body?.unknown) ? reply.body.unknown : [];
				const chunkErrors = Array.isArray(reply.body?.screenshotErrors) ? reply.body.screenshotErrors : [];
				deletedIds.push(...chunkDeleted);
				unknownIds.push(...chunkUnknown);
				screenshotErrors.push(...chunkErrors);
			}
		} finally {
			deletingAllSlugs.delete(slug);
			ids.forEach((id) => deleting.delete(deleteKey(slug, id)));
		}
		if (slug !== state.slug) return;
		const absentIds = [...deletedIds, ...unknownIds];
		const absentSet = new Set(absentIds);
		if (absentIds.length > 0) {
			const boardById = new Map(ids.map((id) => [id, boardForComment(id) ?? initialBoardById.get(id) ?? null]));
			for (const id of absentIds) {
				selected.delete(id);
				clearHighlight(boardById.get(id) ?? boardForComment(id), id);
			}
			const nextComments = state.comments.filter((comment) => !absentSet.has(comment.id));
			store.setComments({ comments: nextComments, ...(state.activeId && absentSet.has(state.activeId) ? { activeId: null } : {}) });
			eachSurface(sendPins);
		}
		const screenshotWarning = screenshotErrors.length > 0
			? screenshotErrors.length === 1 && typeof screenshotErrors[0]?.path === "string"
				? T.deletedAllScreenshotFailedOne(deletedIds.length, screenshotErrors[0].path, screenshotErrors[0].reason || T.error)
				: T.deletedAllScreenshotFailedMany(deletedIds.length, screenshotErrors.length)
			: null;
		if (failedReply) {
			const failureText = T.notDeletedAll(failedReply.body?.reason || failedReply.body?.error || T.error);
			const message = screenshotWarning ? `${screenshotWarning} (${failureText})` : failureText;
			deleteWarning = screenshotWarning ? { slug, text: screenshotWarning } : null;
			deleteFailure = { slug, text: message };
			setStatus(message, true);
			renderComments();
			await loadComments();
			if (slug !== state.slug) return;
			if (needsViewportFocus()) els.viewport.focus();
			return;
		}
		ids.forEach((id) => selected.delete(id));
		deleteFailure = null;
		if (screenshotWarning) {
			deleteWarning = { slug, text: screenshotWarning };
			setStatus(screenshotWarning, true);
		} else {
			deleteWarning = null;
			setStatus(T.deletedAllDone(deletedIds.length), false);
		}
		renderComments();
		await loadComments();
		if (slug !== state.slug) return;
		if (needsViewportFocus()) els.viewport.focus();
	}

	async function setCommentStatus(id, status) {
		const slug = state.slug;
		const reply = await postJson(`api/designs/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}/status`, { status }).catch((error) => ({ ok: false, body: { error: error.message } }));
		if (!reply.ok) setStatus(T.notUpdated(reply.body.reason || reply.body.error || T.error), true);
		else setStatus(status === "resolved" ? T.resolvedDone : T.reopenedDone, false);
		await loadComments();
	}

	els.sendAll.addEventListener("click", async () => {
		const slug = state.slug;
		if (!slug || isSendingAll(slug)) return;
		sendingAllSlugs.add(slug);
		renderSendAll();
		try {
			const reply = await postJson(`api/designs/${encodeURIComponent(slug)}/comments/send-all`, {}).catch((error) => ({ ok: false, body: { error: error?.message || T.error } }));
			if (slug !== state.slug) return;
			if (!reply.ok) setStatus(T.notSentAll(reply.body?.reason || reply.body?.error || T.error), true);
			else setStatus(reply.body?.sent ? T.sentAll(reply.body.sent) : T.noneUnsent, false);
			await loadComments();
		} finally {
			sendingAllSlugs.delete(slug);
			renderSendAll();
		}
	});

	function setMode(mode) {
		store.setMode(mode === "send" ? "send" : "collect");
		els.modeSend.checked = state.mode === "send";
		els.modeCollect.checked = state.mode === "collect";
		labelSend();
		try { win.localStorage.setItem(MODE_KEY, state.mode); } catch { /* storage may be unavailable */ }
	}

	/** The comment box's submit button: Save in Collect, Send in Send now. */
	function labelSend() {
		els.send.textContent = state.mode === "collect" ? T.save : T.send;
	}

	/** The Markers button's tooltip: Hide markers while shown, Show markers while hidden. */
	function labelMarkers() {
		els.markersToggle.title = state.markers ? T.hideMarkersTitle : T.showMarkersTitle;
	}

	/** A new language: the panel, the pins, the Markers button and the submit button, in place (no frame reloads). */
	function relabel() {
		renderComments();
		labelSend();
		labelMarkers();
	}

	function setMarkers(show) {
		const shown = Boolean(show);
		store.setMarkers(shown);
		els.viewport.classList.toggle("gd-pins-hidden", !shown);
		els.markersToggle.setAttribute("aria-pressed", String(shown));
		labelMarkers();
		if (!shown) closePinMenu();
	}

	els.modeSend.addEventListener("change", () => setMode("send"));
	els.modeCollect.addEventListener("change", () => setMode("collect"));
	els.filterOpen.addEventListener("click", () => {
		if (state.filter !== "open") confirmingDeleteAll = false;
		store.setComments({ filter: "open" });
		renderList();
	});
	els.filterResolved.addEventListener("click", () => {
		if (state.filter !== "resolved") confirmingDeleteAll = false;
		store.setComments({ filter: "resolved" });
		renderList();
	});
	els.selectAll.addEventListener("change", () => {
		syncSelectionContext();
		if (isDeletingAll(state.slug)) return;
		if (els.selectAll.checked) state.comments.forEach((comment) => selected.add(comment.id));
		else selected.clear();
		confirmingDeleteAll = false;
		renderList();
	});
	els.deleteAll.addEventListener("click", () => {
		syncSelectionContext();
		if (isDeletingAll(state.slug)) return;
		if (eligibleSelectedComments(state.slug).length === 0) {
			renderList();
			return;
		}
		confirmingDeleteAll = true;
		renderList();
		els.deleteAllNo.focus();
	});
	els.deleteAllNo.addEventListener("click", () => {
		if (isDeletingAll(state.slug)) return;
		confirmingDeleteAll = false;
		renderList();
		els.deleteAll.focus();
	});
	els.deleteAllConfirm.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		if (isDeletingAll(state.slug)) return;
		confirmingDeleteAll = false;
		renderList();
		els.deleteAll.focus();
	});
	els.deleteAllYes.addEventListener("click", () => deleteSelectedComments());
	els.markersToggle.addEventListener("click", () => setMarkers(!state.markers));
	function setPanel(show) {
		els.panel.hidden = !show;
		els.panelToggle.setAttribute("aria-pressed", String(show));
		// The viewport changes size with the panel; without ResizeObserver nothing else reports it.
		if (typeof win.ResizeObserver !== "function") actions.viewportResized();
	}

	els.panelToggle.addEventListener("click", () => setPanel(els.panel.hidden));

	function readRects(data) {
		if (!Array.isArray(data.rects) || data.rects.length > LIMITS.pins) return null;
		const rects = new Map();
		for (const entry of data.rects) {
			if (!entry || typeof entry.id !== "string" || entry.id.length > 32) return null;
			const rect = entry.rect;
			if (rect === null) rects.set(entry.id, null);
			else if (rect && ["x", "y", "width", "height"].every((key) => isFiniteNumber(rect[key]))) rects.set(entry.id, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
			else return null;
		}
		return rects;
	}

	function setCommenting(enabled) {
		store.setCommenting(enabled);
		actions.renderTools();
		els.world.classList.toggle("gd-commenting", enabled);
		state.boards.forEach((board) => board.sizesView?.classList.toggle("gd-commenting", enabled));
		eachSurface(actions.sendMode);
		setStatus(enabled ? T.commentMode : "", false);
		if (!enabled) {
			actions.setHoverBoard(null);
			actions.closePopover();
		}
	}

	els.comment.addEventListener("click", () => setCommenting(!state.commenting));

	return { relabel, storedMode, sendPins, detachedKey, renderPins, renderList, renderComments, loadComments, activeDeleteWarning, setMode, setPanel, setMarkers, closePinMenu, readRects, setCommenting };
}
