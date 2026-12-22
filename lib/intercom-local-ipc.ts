// The intercom daemon's local registration endpoint: an owner-only unix socket
// speaking JSON lines. A Pi session registers the activation it opted in with,
// counts and drains the messages the LAN bridge admitted for it, and loses every
// registration it made when its connection closes, so a session that is gone is
// neither listed nor reachable and its unread messages are discarded. A drain is
// two-phase: its batch stays held until the session acks it, so a read that
// failed or timed out after the daemon answered gets the same batch again.
// A message one read cannot hold drains a page at a time, and a message the
// daemon saved as an attachment drains as a reference to its file.
// A session can also run this machine's side of a pairing (`pair-*`): the
// pairing belongs to the connection that started it and expires when it closes.

import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { INTERCOM_LIMITS, INTERCOM_NAME_CHARS, type IntercomAdmission, type IntercomSender } from "./intercom-bridge.ts";
import type { IntercomPairingStatus } from "./intercom-daemon.ts";
import { createPassiveIntercomInbox } from "./passive-intercom-inbox.ts";

/**
 * A drain answer carries at most 32 messages whose read lines fit the read budget, or one page, hence the larger answer bound.
 * A client gives the daemon `callTimeoutMs` to accept its connection and to answer each call.
 */
export const INTERCOM_LOCAL_LIMITS = { requestLineBytes: 1024, answerLineBytes: 1024 * 1024, aliasChars: 32, registrations: 32, callTimeoutMs: 2000 };

/** A registered alias, as peers list it: letters, digits, space, dot, underscore and dash, starting with a letter or digit, 1 to 32 characters. */
export const INTERCOM_ALIAS = new RegExp(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,${INTERCOM_LOCAL_LIMITS.aliasChars - 1}}$`);

/**
 * Control (C0, DEL, C1), format (bidi, zero-width, BOM, soft hyphen, tags) and line/paragraph
 * separator characters: text shown verbatim, like an alias, must not carry them.
 */
export const INTERCOM_UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]/u;
const UNSAFE_EVERYWHERE = new RegExp(INTERCOM_UNSAFE_TEXT.source, "gu");

/** The most one read shows: a message whose read line (`intercomReadLine`) is larger is read in pages that fit it. */
export const INTERCOM_READ_BUDGET_BYTES = 16 * 1024 - 512;

/**
 * The longest sender a read line names: a `gentle-shell intercom pair --for` credential name (1 to INTERCOM_NAME_CHARS
 * letters, digits, dots, dashes or underscores, none escaped) and a ServeAuth device id (`dev_` and 16 hex). A sender checks
 * its message's read line against it before consent, since it cannot know which name the receiving machine gave its credential.
 */
export const INTERCOM_LONGEST_SENDER: IntercomSender = { name: "n".repeat(INTERCOM_NAME_CHARS), deviceId: `dev_${"0".repeat(16)}` };

/** A drain's refusal when a sender check threw: nothing moved, so a later drain can return the same messages. */
export const INTERCOM_SENDER_CHECK_FAILED = "the sender check failed; the messages stay queued";

export type IntercomRegistration = { activationId: string; alias: string };

export type IntercomLocalAnswer = { ok: true } | { ok: false; error: string };
/** A message over the inline bound, saved by the daemon as an owner-only file (`createIntercomAttachments`). */
export type IntercomAttachment = { path: string; bytes: number; sha256: string };
/**
 * One drained message: the sender's device name and id as the bridge authenticated them, and the text, or `page` of
 * `pages` of it for a message one read cannot hold; or, in place of the text, the attachment the daemon saved it as.
 */
export type IntercomLocalMessage = { from: string; fromId: string; text: string; page?: number; pages?: number } | { from: string; fromId: string; attachment: IntercomAttachment };
/**
 * `batch` names a non-empty drain, held until `ack(batch)`; until then every drain returns it again, minus revoked senders.
 * `remaining` answers a capped drain: how many messages stay queued behind it.
 */
export type IntercomLocalDrain = { ok: true; batch?: string; messages: IntercomLocalMessage[]; remaining?: number } | { ok: false; error: string };
/** How many messages a drain would still return (a held batch and the queue, minus revoked senders); counting drains nothing. */
export type IntercomLocalCount = { ok: true; count: number } | { ok: false; error: string };
/** The most a drain takes, oldest first; bytes count each message's read line. The first message always fits. */
export type IntercomDrainLimit = { max: number; maxBytes: number };

export interface IntercomLocalIpc {
	registrations(): IntercomRegistration[];
	/** Routes a bridge delivery to the registered inbox; an unregistered activation is inactive, a delivery without a sender invalid. */
	admit(activationId: string, message: unknown, from: IntercomSender): IntercomAdmission;
	/** Queues the reference to an attachment the daemon saved, under the same rules and bounds as `admit`. */
	attach(activationId: string, attachment: IntercomAttachment, from: IntercomSender): IntercomAdmission;
	close(): Promise<void>;
}

/** A pairing this machine's owner starts, with the address the other machine dials. */
export type IntercomLocalPairStart = { ok: true; pairing: string; code: string; expiresAt: number; host: string; port: number } | { ok: false; error: string };
export type IntercomLocalPairStatus = { ok: true; status: IntercomPairingStatus } | { ok: false; error: string };

/** The daemon's pairings as the local socket runs them; undefined while the daemon is still starting. */
export interface IntercomLocalPairing {
	start(): { id: string; code: string; expiresAt: number; host: string; port: number };
	status(id: string): IntercomPairingStatus | undefined;
	confirm(id: string): IntercomPairingStatus | undefined;
	reject(id: string): IntercomPairingStatus | undefined;
	/** Ends an open pairing as expired: its connection closed. */
	expire(id: string): void;
}

export interface IntercomLocalIpcOptions {
	/** Whether a sender device is still authorized; a drain drops the messages of one that is not, and fails, moving nothing, when it throws. */
	isSenderValid?(fromId: string): boolean;
	/** The pairings a session may run; without it every `pair-*` request is refused. */
	pairing?(): IntercomLocalPairing | undefined;
	/** Called with the number of open session connections each time it changes. */
	onConnections?(count: number): void;
	/** Stops a daemon a session started (`serve --while-sessions`) through its own idle path; without it `stop` is refused. */
	stop?(): void;
}

type PairOp = "pair-status" | "pair-confirm" | "pair-reject";
type Request = { op: "register"; activationId: string; alias: string } | { op: "drain"; activationId: string; limit?: IntercomDrainLimit }
	| { op: "ack"; activationId: string; batch: string } | { op: "count" | "unregister"; activationId: string }
	| { op: "pair-start" } | { op: "stop" } | { op: PairOp; pairing: string };

const refuse = (error: string) => ({ ok: false as const, error });
/** Why the daemon refuses `alias` for a registration, or undefined when it accepts it (trimmed). */
export function intercomAliasError(alias: unknown): string | undefined {
	if (typeof alias !== "string" || alias.trim() === "" || alias.length > INTERCOM_LOCAL_LIMITS.aliasChars) {
		return `alias must be non-blank text of at most ${INTERCOM_LOCAL_LIMITS.aliasChars} characters`;
	}
	if (INTERCOM_UNSAFE_TEXT.test(alias)) return "alias must not contain control, bidi or line separator characters";
	if (!INTERCOM_ALIAS.test(alias.trim())) return "alias must start with a letter or digit and contain only letters, digits, spaces, dots, underscores and dashes";
	return undefined;
}
const sameUser = (uid: number) => typeof process.getuid !== "function" || uid === process.getuid();
const alreadyListening = (path: string) => new Error(`An intercom daemon is already listening on ${path}`);
const validSender = (from: unknown): from is IntercomSender => typeof from === "object" && from !== null
	&& typeof (from as IntercomSender).deviceId === "string" && (from as IntercomSender).deviceId !== ""
	&& typeof (from as IntercomSender).name === "string" && (from as IntercomSender).name !== "";
const escapeUnsafe = (json: string) => json.replace(UNSAFE_EVERYWHERE, (char) => Array.from({ length: char.length }, (_, index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, "0")}`).join(""));
/**
 * A message as `intercom_read` shows it: the JSON line `{from, fromId, text}`, `{from, fromId, page, pages, text}` for a page,
 * or `{from, fromId, attachment: {path, bytes, sha256}}`, with every character INTERCOM_UNSAFE_TEXT matches written as
 * `\uXXXX` (JSON.stringify leaves DEL, C1, format and separator characters raw), so none reaches a model raw.
 */
export const intercomReadLine = (message: IntercomLocalMessage) => escapeUnsafe(JSON.stringify("attachment" in message
	? { from: message.from, fromId: message.fromId, attachment: { path: message.attachment.path, bytes: message.attachment.bytes, sha256: message.attachment.sha256 } }
	: message.page === undefined ? { from: message.from, fromId: message.fromId, text: message.text }
		: { from: message.from, fromId: message.fromId, page: message.page, pages: message.pages, text: message.text }));
const readLineBytes = (message: IntercomLocalMessage) => Buffer.byteLength(intercomReadLine(message));

/**
 * The pages of a text whose read line passes INTERCOM_READ_BUDGET_BYTES, cut between characters so that each page's read
 * line, page numbers included, fits it. Each page holds at least one character, so the text's length bounds the page numbers.
 */
function readPages(message: { from: string; fromId: string; text: string }): string[] {
	const room = INTERCOM_READ_BUDGET_BYTES - readLineBytes({ ...message, text: "", page: message.text.length, pages: message.text.length });
	const pages: string[] = [];
	let page = "", bytes = 0;
	for (const char of message.text) {
		// What the character costs in the line: JSON escaping and the unsafe-character escapes both work one character at a time.
		const cost = Buffer.byteLength(escapeUnsafe(JSON.stringify(char).slice(1, -1)));
		if (page !== "" && bytes + cost > room) { pages.push(page); page = ""; bytes = 0; }
		page += char;
		bytes += cost;
	}
	pages.push(page);
	return pages;
}

/** A request line and the id its answer echoes; a request without an id gets an answer without one, as older clients expect. */
function parseLine(line: string): { id?: number; request: Request | string } {
	let value: unknown;
	try { value = JSON.parse(line); } catch { value = undefined; }
	if (typeof value !== "object" || value === null || Array.isArray(value)) return { request: "a request must be one JSON object per line" };
	const { id } = value as Record<string, unknown>;
	if (id === undefined) return { request: parseRequest(value as Record<string, unknown>) };
	if (!Number.isSafeInteger(id)) return { request: "id must be an integer" };
	return { id: id as number, request: parseRequest(value as Record<string, unknown>) };
}

function parseRequest({ op, activationId, alias, max, maxBytes, batch, pairing }: Record<string, unknown>): Request | string {
	if (op === "pair-start") return pairing === undefined ? { op } : "pair-start takes no pairing";
	if (op === "stop") return { op };
	if (op === "pair-status" || op === "pair-confirm" || op === "pair-reject") {
		if (typeof pairing !== "string" || pairing.length === 0 || pairing.length > 64) return "pairing must be the id pair-start returned";
		return { op, pairing };
	}
	if (op !== "register" && op !== "drain" && op !== "count" && op !== "ack" && op !== "unregister") {
		return "op must be register, drain, count, ack, unregister, pair-start, pair-status, pair-confirm, pair-reject or stop";
	}
	// The bridge's own rule for a destination, so every registered id is addressable.
	if (typeof activationId !== "string" || activationId.length === 0 || activationId.length > INTERCOM_LIMITS.activationIdChars) {
		return `activationId must be text of 1 to ${INTERCOM_LIMITS.activationIdChars} characters`;
	}
	if (op === "drain" && (max !== undefined || maxBytes !== undefined)) {
		if (!Number.isSafeInteger(max) || !Number.isSafeInteger(maxBytes) || (max as number) < 1 || (maxBytes as number) < 1) return "max and maxBytes must be positive integers";
		return { op, activationId, limit: { max: max as number, maxBytes: maxBytes as number } };
	}
	if (op === "ack") {
		if (typeof batch !== "string" || batch.length === 0 || batch.length > 64) return "batch must be the id a drain returned";
		return { op, activationId, batch };
	}
	if (op !== "register") return { op, activationId };
	const refused = intercomAliasError(alias);
	return refused ?? { op, activationId, alias: (alias as string).trim() };
}

/** True when something accepts connections on `path`; any answer other than a refusal counts, so a live daemon is never displaced. */
function answers(path: string): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const probe = createConnection(path);
	probe.once("connect", () => { probe.destroy(); resolve(true); });
	probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code !== "ECONNREFUSED"));
	return promise;
}

/** Prepares an owner-only directory for `path` and removes only a dead socket of this user's left there. */
async function claimSocketPath(path: string): Promise<void> {
	const dir = dirname(path);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const dirStat = await lstat(dir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !sameUser(dirStat.uid) || (dirStat.mode & 0o777) !== 0o700) {
		throw new Error(`The intercom socket directory ${dir} must be a real directory only its owner can access (0700)`);
	}
	const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
	if (!existing) return;
	if (!existing.isSocket() || !sameUser(existing.uid)) throw new Error(`${path} exists and is not this user's intercom socket`);
	if (await answers(path)) throw alreadyListening(path);
	await unlink(path);
}

/**
 * Listens on `path` (mode 0600 in a 0700 directory). Unix only, like the session
 * transport: Windows is refused. Fails when a daemon already listens there.
 */
export async function startIntercomLocalIpc(path: string, options: IntercomLocalIpcOptions = {}): Promise<IntercomLocalIpc> {
	if (process.platform === "win32") throw new Error("The intercom local socket is a unix socket; Windows is not supported");
	await claimSocketPath(path);
	// Whether a sender is still authorized, undefined when the check threw. A drain then refuses, moving nothing; counting
	// (`count`, a drain's `remaining`) only informs, so it counts the message rather than failing the answer.
	const senderValid = (fromId: string): boolean | undefined => { try { return options.isSenderValid?.(fromId) ?? true; } catch { return undefined; } };
	const counted = (fromId: string) => senderValid(fromId) !== false;
	// The inbox owns validity and capacity; `senders` runs beside it, one per admitted message, in the same order, with the
	// next page to read of a message read in pages, or the attachment whose path the inbox holds in its place.
	// `held` is the drained batch awaiting its ack, outside the inbox; `continues` when it is a page of the first queued message.
	type Queued = IntercomSender & { next?: number; attachment?: IntercomAttachment };
	type Entry = { alias: string; owner: Socket; inbox: ReturnType<typeof createPassiveIntercomInbox>; senders: Queued[]; held?: { batch: string; messages: IntercomLocalMessage[]; continues?: true } };
	const shown = (message: Queued & { text: string }): IntercomLocalMessage => message.attachment
		? { from: message.name, fromId: message.deviceId, attachment: message.attachment }
		: { from: message.name, fromId: message.deviceId, text: message.text };
	const tooLong = (message: Queued & { text: string }) => !message.attachment && readLineBytes(shown(message)) > INTERCOM_READ_BUDGET_BYTES;
	// The queued messages a drain would still return: the first one, while a page of it is held, is counted with that page.
	const queuedCount = (entry: Entry) => entry.senders.filter((sender) => counted(sender.deviceId)).length
		- (entry.held?.continues && counted(entry.senders[0]!.deviceId) ? 1 : 0);
	const entries = new Map<string, Entry>();
	const connections = new Set<Socket>();
	// Each pairing a connection started, by id: only that connection sees or decides it.
	const pairings = new Map<string, Socket>();

	const release = (socket: Socket) => {
		for (const [id, entry] of entries) if (entry.owner === socket) { entry.inbox.close(); entries.delete(id); }
		for (const [id, owner] of pairings) if (owner === socket) { pairings.delete(id); options.pairing?.()?.expire(id); }
	};
	const pair = (socket: Socket, request: Extract<Request, { op: "pair-start" | PairOp }>): IntercomLocalPairStart | IntercomLocalPairStatus => {
		const pairing = options.pairing?.();
		if (!pairing) return refuse("this intercom daemon cannot pair now");
		if (request.op === "pair-start") {
			const started = pairing.start();
			pairings.set(started.id, socket);
			return { ok: true, pairing: started.id, code: started.code, expiresAt: started.expiresAt, host: started.host, port: started.port };
		}
		if (pairings.get(request.pairing) !== socket) return refuse("no pairing with that id was started on this connection");
		const status = request.op === "pair-status" ? pairing.status(request.pairing) : request.op === "pair-confirm" ? pairing.confirm(request.pairing) : pairing.reject(request.pairing);
		return status ? { ok: true, status } : refuse("that pairing is gone");
	};
	const drain = (entry: Entry, activationId: string, limit?: IntercomDrainLimit): IntercomLocalDrain => {
		// Every sender is checked before anything moves, so a check that throws leaves the held batch and the queue as they were.
		const heldValid = entry.held?.messages.map((message) => senderValid(message.fromId)) ?? [];
		const keepHeld = heldValid.includes(true);
		const keptQueued = keepHeld ? [] : entry.senders.map((sender) => senderValid(sender.deviceId));
		if (heldValid.includes(undefined) || keptQueued.includes(undefined)) return refuse(INTERCOM_SENDER_CHECK_FAILED);
		if (entry.held && keepHeld) entry.held.messages = entry.held.messages.filter((_, i) => heldValid[i]);
		else {
			entry.held = undefined;
			const senders = entry.senders.splice(0);
			const queued = entry.inbox.drainLocal().map((text, i) => ({ ...senders[i]!, text })).filter((_, i) => keptQueued[i]);
			const held: IntercomLocalMessage[] = [];
			let rest = queued, continues = false;
			if (queued[0] && tooLong(queued[0])) {
				// A message one read cannot hold drains alone, one page per drain; until its last page it stays first in the queue,
				// the cursor already past the held page, so an unacked page comes back as the held batch and an ack moves on.
				const [head] = queued;
				const pages = readPages({ from: head.name, fromId: head.deviceId, text: head.text });
				const index = head.next ?? 0;
				held.push({ from: head.name, fromId: head.deviceId, page: index + 1, pages: pages.length, text: pages[index]! });
				continues = index + 1 < pages.length;
				rest = continues ? [{ ...head, next: index + 1 }, ...queued.slice(1)] : queued.slice(1);
			} else {
				// Oldest first within the limit, stopping before a message read in pages, which waits for a drain of its own.
				let taken = 0, bytes = 0;
				while (taken < queued.length && !tooLong(queued[taken]!) && (!limit || (taken < limit.max && (taken === 0 || bytes + readLineBytes(shown(queued[taken]!)) <= limit.maxBytes)))) {
					bytes += readLineBytes(shown(queued[taken]!));
					held.push(shown(queued[taken++]!));
				}
				rest = queued.slice(taken);
			}
			// The rest goes back in order with its senders: admission is synchronous, so no delivery interleaves. The inbox was
			// just emptied and each text passed it before, so it is admitted again; were it not, the message and every one
			// after it join the held batch rather than being lost, and `remaining` still counts only what is queued.
			let requeued = true;
			for (const { text, ...message } of rest) {
				requeued &&= entry.inbox.admit(activationId, text, message.deviceId) === "admitted";
				if (requeued) entry.senders.push(message);
				else held.push(shown({ ...message, text }));
			}
			if (held.length > 0) entry.held = { batch: randomUUID(), messages: held, ...(continues && entry.senders[0]?.next !== undefined ? { continues: true as const } : {}) };
		}
		// Counted like the drain that would take them: a revoked sender's messages are not waiting; a check that throws counts them.
		const remaining = limit ? { remaining: queuedCount(entry) } : {};
		return entry.held ? { ok: true, batch: entry.held.batch, messages: entry.held.messages, ...remaining } : { ok: true, messages: [], ...remaining };
	};
	const handle = (socket: Socket, request: Request): IntercomLocalAnswer | IntercomLocalDrain | IntercomLocalCount | IntercomLocalPairStart | IntercomLocalPairStatus => {
		if (request.op === "stop") {
			if (!options.stop) return refuse("this intercom daemon was not started by a session; stop `gentle-shell intercom serve` where it runs");
			// The answer is written before the daemon closes, which happens after this turn.
			setImmediate(options.stop);
			return { ok: true };
		}
		if (!("activationId" in request)) return pair(socket, request);
		const entry = entries.get(request.activationId);
		if (request.op === "register") {
			if (entry) return refuse("activationId is already registered");
			if ([...entries.values()].some((other) => other.alias === request.alias)) return refuse("alias is already registered");
			if (entries.size >= INTERCOM_LOCAL_LIMITS.registrations) {
				return refuse(`the intercom daemon already holds the maximum of ${INTERCOM_LOCAL_LIMITS.registrations} registrations`);
			}
			entries.set(request.activationId, { alias: request.alias, owner: socket, inbox: createPassiveIntercomInbox(request.activationId), senders: [] });
			return { ok: true };
		}
		if (entry?.owner !== socket) return refuse("activationId is not registered on this connection");
		if (request.op === "drain") return drain(entry, request.activationId, request.limit);
		if (request.op === "count") {
			const held = entry.held?.messages.filter((message) => counted(message.fromId)).length ?? 0;
			return { ok: true, count: held + queuedCount(entry) };
		}
		if (request.op === "ack") {
			if (entry.held?.batch !== request.batch) return refuse("that batch is not awaiting an ack");
			entry.held = undefined;
			return { ok: true };
		}
		entry.inbox.close();
		entries.delete(request.activationId);
		return { ok: true };
	};

	const connectionsChanged = () => options.onConnections?.(connections.size);
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		connections.add(socket);
		connectionsChanged();
		const reply = (answer: object) => socket.write(`${JSON.stringify(answer)}\n`);
		let buffer = "", overflowed = false;
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			if (overflowed) return;
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			// An oversized line ends the connection, unanswered requests in the same chunk included.
			if ([buffer, ...lines].some((line) => Buffer.byteLength(line) > INTERCOM_LOCAL_LIMITS.requestLineBytes)) {
				overflowed = true;
				reply(refuse(`a request line must be at most ${INTERCOM_LOCAL_LIMITS.requestLineBytes} bytes`));
				return void socket.end();
			}
			for (const line of lines) {
				const { id, request } = parseLine(line);
				const answer = typeof request === "string" ? refuse(request) : handle(socket, request);
				reply(id === undefined ? answer : { ...answer, id });
			}
		});
		// Registrations go before the daemon's side closes, so a client that saw the close sees them gone.
		socket.on("end", () => { release(socket); socket.end(); });
		socket.on("error", () => {});
		socket.on("close", () => { release(socket); connections.delete(socket); connectionsChanged(); });
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "EADDRINUSE" ? alreadyListening(path) : error));
		server.listen(path, () => resolve());
	});
	const close = () => {
		for (const socket of connections) { socket.destroy(); release(socket); }
		return new Promise<void>((resolve) => server.close(() => resolve()));
	};
	await chmod(path, 0o600).catch(async (error: unknown) => { await close(); throw error; });
	const queue = (activationId: string, message: unknown, from: IntercomSender, attachment?: IntercomAttachment): IntercomAdmission => {
		const entry = entries.get(activationId);
		if (!entry) return "inactive";
		if (!validSender(from)) return "invalid-message";
		const status = entry.inbox.admit(activationId, message, from.deviceId);
		if (status === "admitted") entry.senders.push({ deviceId: from.deviceId, name: from.name, ...(attachment ? { attachment } : {}) });
		return status;
	};
	return {
		registrations: () => [...entries].map(([activationId, entry]) => ({ activationId, alias: entry.alias })),
		admit: (activationId, message, from) => queue(activationId, message, from),
		// The inbox holds the path in the attachment's place, so it counts against the same bounds as any message.
		attach: (activationId, attachment, from) => queue(activationId, attachment.path, from, attachment),
		close,
	};
}

export interface IntercomLocalClient {
	register(activationId: string, alias: string): Promise<IntercomLocalAnswer>;
	drain(activationId: string, limit?: IntercomDrainLimit): Promise<IntercomLocalDrain>;
	/** Releases the batch a drain returned, once the session has shown it. */
	ack(activationId: string, batch: string): Promise<IntercomLocalAnswer>;
	count(activationId: string): Promise<IntercomLocalCount>;
	unregister(activationId: string): Promise<IntercomLocalAnswer>;
	/** Starts a pairing owned by this connection; the code is for this machine's owner, never for a model. */
	pairStart(): Promise<IntercomLocalPairStart>;
	pairStatus(pairing: string): Promise<IntercomLocalPairStatus>;
	/** This machine's owner saw matching words. */
	pairConfirm(pairing: string): Promise<IntercomLocalPairStatus>;
	pairReject(pairing: string): Promise<IntercomLocalPairStatus>;
	/** Asks a daemon a session started to stop; one its owner started refuses. */
	stop(): Promise<IntercomLocalAnswer>;
	/** Ends the connection; the daemon drops its registrations before this resolves. */
	close(): Promise<void>;
}

/** A call the daemon did not answer in time while the connection stays open: its registrations and held batch stand. */
export class IntercomCallTimeout extends Error {}

/**
 * Connects a session to the daemon's local socket. Each request carries an id its answer echoes.
 * The connection and each call fail after `timeoutMs` instead of waiting on a daemon that stopped answering. A drain,
 * count or ack that times out fails alone with IntercomCallTimeout, as its outcome is safe to leave in place (a drained
 * batch stays held, counting moves nothing, a repeated ack is refused): the connection, its registrations and a held batch
 * stay, and the late answer is dropped. A register or unregister that times out may have been applied, so it drops the
 * connection, and with it every registration the daemon holds for it, and fails as closed: a retry on a new connection
 * starts clean. An older daemon answers without ids, in request order; there, a timed-out call fails with a plain Error
 * and drops the connection, as a late answer could not be told from the next call's.
 */
export async function connectIntercomLocal(path: string, options: { timeoutMs?: number } = {}): Promise<IntercomLocalClient> {
	const timeoutMs = options.timeoutMs ?? INTERCOM_LOCAL_LIMITS.callTimeoutMs;
	const silent = () => new Error(`The intercom daemon did not answer within ${timeoutMs} ms`);
	const closedError = () => new Error("The intercom daemon connection closed");
	const socket = createConnection(path);
	await new Promise<void>((resolve, reject) => {
		const fail = (error: Error) => { clearTimeout(timer); socket.destroy(); reject(error); };
		const timer = setTimeout(() => fail(silent()), timeoutMs);
		socket.once("error", fail);
		socket.once("connect", () => { clearTimeout(timer); socket.off("error", fail); resolve(); });
	});
	type Pending = { resolve(value: never): void; reject(error: Error): void; timer: NodeJS.Timeout };
	// By request id, oldest first: an answer without an id goes to the oldest call.
	const pending = new Map<number, Pending>();
	let nextId = 0, echoesIds = false;
	const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("error", () => {});
	socket.on("close", () => {
		for (const call of pending.values()) { clearTimeout(call.timer); call.reject(closedError()); }
		pending.clear();
	});
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		if (Buffer.byteLength(buffer) > INTERCOM_LOCAL_LIMITS.answerLineBytes) socket.destroy();
		let answers: never[];
		try { answers = lines.map((line) => JSON.parse(line) as never); } catch { return void socket.destroy(); }
		for (const answer of answers) {
			const id = (answer as { id?: unknown } | null)?.id;
			if (typeof id === "number") { echoesIds = true; delete (answer as { id?: unknown }).id; }
			const key = typeof id === "number" ? id : pending.keys().next().value;
			const call = key === undefined ? undefined : pending.get(key);
			// No call waits for it: the answer of a call that timed out.
			if (!call || key === undefined) continue;
			pending.delete(key);
			clearTimeout(call.timer);
			call.resolve(answer);
		}
	});
	// The wire shape: a drain limit travels as flat max and maxBytes fields.
	const call = <T>(request: Request | { op: "drain"; activationId: string; max?: number; maxBytes?: number }): Promise<T> => new Promise<T>((resolve, reject) => {
		if (!socket.writable) return reject(closedError());
		const id = nextId++;
		pending.set(id, { resolve: resolve as (value: never) => void, reject, timer: setTimeout(() => {
			pending.delete(id);
			// A pair-start that may have been applied left a pairing only this connection owns: dropping it expires that pairing.
			const ambiguous = request.op === "register" || request.op === "unregister" || request.op === "pair-start";
			if (echoesIds && !ambiguous) return reject(new IntercomCallTimeout(silent().message));
			// A register or unregister the daemon may have applied, or, without echoed ids, a lost answer that would misplace
			// every later one: the connection goes.
			reject(ambiguous ? closedError() : silent());
			socket.destroy();
		}, timeoutMs) });
		socket.write(`${JSON.stringify({ ...request, id })}\n`);
	});
	return {
		register: (activationId, alias) => call({ op: "register", activationId, alias }),
		drain: (activationId, limit) => call({ op: "drain", activationId, ...limit }),
		ack: (activationId, batch) => call({ op: "ack", activationId, batch }),
		count: (activationId) => call({ op: "count", activationId }),
		unregister: (activationId) => call({ op: "unregister", activationId }),
		pairStart: () => call({ op: "pair-start" }),
		pairStatus: (pairing) => call({ op: "pair-status", pairing }),
		pairConfirm: (pairing) => call({ op: "pair-confirm", pairing }),
		pairReject: (pairing) => call({ op: "pair-reject", pairing }),
		stop: () => call({ op: "stop" }),
		close: async () => {
			socket.end();
			const timer = setTimeout(() => socket.destroy(), timeoutMs);
			await closed;
			clearTimeout(timer);
		},
	};
}
