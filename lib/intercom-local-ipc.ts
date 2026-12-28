// The intercom daemon's local registration endpoint: an owner-only unix socket
// speaking JSON lines. A Pi session registers the activation it opted in with,
// counts and drains the messages the LAN bridge admitted for it, and loses every
// registration it made when its connection closes, so a session that is gone is
// neither listed nor reachable and its unread messages are discarded. A drain is
// two-phase: its batch stays held until the session acks it, so a read that
// failed or timed out after the daemon answered gets the same batch again.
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
 * A drain answer carries at most 32 messages of 4096 bytes, JSON-escaped, hence the larger answer bound.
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

/** The most one read shows: a message whose read line (`intercomReadLine`) is larger is refused at admission. */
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
/** One drained message: the sender's device name and id as the bridge authenticated them, the text, the bridge's id for it (none from an older daemon), and the recipient that answers it, when the daemon knows one. */
export type IntercomLocalMessage = { from: string; fromId: string; text: string; id?: string; replyTo?: string };
/**
 * `batch` names a non-empty drain, held until `ack(batch)`; until then every drain returns it again, minus revoked senders.
 * `remaining` answers a capped drain: how many messages stay queued behind it.
 */
export type IntercomLocalDrain = { ok: true; batch?: string; messages: IntercomLocalMessage[]; remaining?: number } | { ok: false; error: string };
/** How many messages a drain would still return (a held batch and the queue, minus revoked senders); counting drains nothing. */
export type IntercomLocalCount = { ok: true; count: number } | { ok: false; error: string };
/** Tells a session that asked for it that a trusted sender's message waits; never its text. */
export type IntercomTrustedSignal = { from: string; fromId: string };
/** The most a drain takes, oldest first; bytes count each message's read line. The first message always fits. */
export type IntercomDrainLimit = { max: number; maxBytes: number };

export interface IntercomLocalIpc {
	registrations(): IntercomRegistration[];
	/**
	 * Routes a bridge delivery to the registered inbox; an unregistered activation is inactive, a delivery without a sender
	 * invalid, one whose read line passes INTERCOM_READ_BUDGET_BYTES too large.
	 */
	admit(activationId: string, message: unknown, from: IntercomSender, messageId?: string, replyTo?: string): IntercomAdmission;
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
	/** Whether the person trusts a sender device right now; without it, or when it throws, no sender is trusted. */
	isSenderTrusted?(fromId: string): boolean;
	/** The pairings a session may run; without it every `pair-*` request is refused. */
	pairing?(): IntercomLocalPairing | undefined;
	/** Called with the number of open session connections each time it changes. */
	onConnections?(count: number): void;
	/** Stops a daemon a session started (`serve --while-sessions`) through its own idle path; without it `stop` is refused. */
	stop?(): void;
}

type PairOp = "pair-status" | "pair-confirm" | "pair-reject";
type Request = { op: "register"; activationId: string; alias: string; wake: boolean } | { op: "drain"; activationId: string; limit?: IntercomDrainLimit; from?: string }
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
/**
 * A message as `intercom_read` shows it: the JSON line `{from, fromId, text}`, plus `replyTo` when it has one, with every character INTERCOM_UNSAFE_TEXT
 * matches written as `\uXXXX` (JSON.stringify leaves DEL, C1, format and separator characters raw), so none reaches a model raw.
 */
export const intercomReadLine = (message: IntercomLocalMessage) => JSON.stringify({ from: message.from, fromId: message.fromId, text: message.text, replyTo: message.replyTo })
	.replace(UNSAFE_EVERYWHERE, (char) => Array.from({ length: char.length }, (_, index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, "0")}`).join(""));
const readLineBytes = (message: IntercomLocalMessage) => Buffer.byteLength(intercomReadLine(message));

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

function parseRequest({ op, activationId, alias, max, maxBytes, batch, from, wake, pairing }: Record<string, unknown>): Request | string {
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
		if (from !== undefined && (typeof from !== "string" || from === "")) return "from must be a device id";
		return { op, activationId, limit: { max: max as number, maxBytes: maxBytes as number }, ...(typeof from === "string" ? { from } : {}) };
	}
	if (op === "drain" && from !== undefined) return "from needs max and maxBytes";
	if (op === "ack") {
		if (typeof batch !== "string" || batch.length === 0 || batch.length > 64) return "batch must be the id a drain returned";
		return { op, activationId, batch };
	}
	if (op !== "register") return { op, activationId };
	const refused = intercomAliasError(alias);
	return refused ?? { op, activationId, alias: (alias as string).trim(), wake: wake === true };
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
	// The inbox owns validity and capacity; `senders` runs beside it, one per admitted message, in the same order.
	// `held` are the drained batches awaiting their ack, outside the inbox: one for each trusted sender, so none hides another's.
	const senderTrusted = (fromId: string): boolean => { try { return options.isSenderTrusted?.(fromId) === true; } catch { return false; } };
	type Entry = { alias: string; wake: boolean; owner: Socket; inbox: ReturnType<typeof createPassiveIntercomInbox>; senders: (IntercomSender & { messageId?: string; replyTo?: string })[]; held: { batch: string; messages: IntercomLocalMessage[] }[] };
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
	/** Messages of still authorized senders, held or queued, without those of the batch being handed over. */
	const waiting = (entry: Entry, handed?: Entry["held"][number]) => entry.held.reduce((sum, batch) => batch === handed ? sum : sum + batch.messages.filter((message) => counted(message.fromId)).length, 0)
		+ entry.senders.filter((sender) => counted(sender.deviceId)).length;
	// With `from`, only that sender's messages, and only while the person trusts it at this very moment.
	const drain = (entry: Entry, activationId: string, limit?: IntercomDrainLimit, from?: string): IntercomLocalDrain => {
		if (from !== undefined && !senderTrusted(from)) return { ok: true, messages: [] };
		// Every sender is checked before anything moves, so a check that throws leaves the held batch and the queue as they were.
		const checked = entry.held.filter(({ messages }) => from === undefined || messages.every(({ fromId }) => fromId === from))
			.map((held) => ({ held, valid: held.messages.map((message) => senderValid(message.fromId)) }));
		const own = checked.find(({ valid }) => valid.includes(true));
		const keptQueued = own ? [] : entry.senders.map((sender) => senderValid(sender.deviceId));
		if (checked.some(({ valid }) => valid.includes(undefined)) || keptQueued.includes(undefined)) return refuse(INTERCOM_SENDER_CHECK_FAILED);
		for (const { held, valid } of checked) held.messages = held.messages.filter((_, i) => valid[i]);
		entry.held = entry.held.filter(({ messages }) => messages.length > 0);
		let batch = own?.held;
		if (!batch) {
			const senders = entry.senders.splice(0);
			const messages = entry.inbox.drainLocal().map((text, i) => ({ from: senders[i].name, fromId: senders[i].deviceId, text, id: senders[i].messageId, replyTo: senders[i].replyTo })).filter((_, i) => keptQueued[i]);
			const wanted = from === undefined ? messages : messages.filter((message) => message.fromId === from);
			let taken = limit ? 0 : wanted.length, bytes = 0;
			while (limit && taken < wanted.length && taken < limit.max && (taken === 0 || bytes + readLineBytes(wanted[taken]) <= limit.maxBytes)) {
				bytes += readLineBytes(wanted[taken++]);
			}
			const held = wanted.slice(0, taken);
			const takenMessages = new Set(held);
			// The rest goes back in order with its senders: admission is synchronous, so no delivery interleaves. The inbox was
			// just emptied and each text passed it before, so it is admitted again; were it not, the message and every one
			// after it join the held batch rather than being lost, and `remaining` still counts only what is queued.
			for (const message of messages.filter((message) => !takenMessages.has(message))) {
				if (held.length === taken && entry.inbox.admit(activationId, message.text) === "admitted") entry.senders.push({ deviceId: message.fromId, name: message.from, messageId: message.id, replyTo: message.replyTo });
				else held.push(message);
			}
			if (held.length > 0) entry.held.push(batch = { batch: randomUUID(), messages: held });
		}
		// Counted like the drain that would take them: a revoked sender's messages are not waiting; a check that throws counts them.
		const remaining = limit ? { remaining: waiting(entry, batch) } : {};
		return batch ? { ok: true, batch: batch.batch, messages: batch.messages, ...remaining } : { ok: true, messages: [], ...remaining };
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
			entries.set(request.activationId, { alias: request.alias, wake: request.wake, owner: socket, inbox: createPassiveIntercomInbox(request.activationId), senders: [], held: [] });
			return { ok: true };
		}
		if (entry?.owner !== socket) return refuse("activationId is not registered on this connection");
		if (request.op === "drain") return drain(entry, request.activationId, request.limit, request.from);
		if (request.op === "count") {
			return { ok: true, count: waiting(entry) };
		}
		if (request.op === "ack") {
			const acked = entry.held.findIndex(({ batch }) => batch === request.batch);
			if (acked < 0) return refuse("that batch is not awaiting an ack");
			entry.held.splice(acked, 1);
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
	return {
		registrations: () => [...entries].map(([activationId, entry]) => ({ activationId, alias: entry.alias })),
		admit: (activationId, message, from, messageId, replyTo) => {
			const entry = entries.get(activationId);
			if (!entry) return "inactive";
			if (!validSender(from)) return "invalid-message";
			// Escaping can grow a 4096-byte text about sixfold: refused here, no single read passes the budget.
			if (typeof message === "string" && readLineBytes({ from: from.name, fromId: from.deviceId, text: message, replyTo }) > INTERCOM_READ_BUDGET_BYTES) return "too-large";
			const status = entry.inbox.admit(activationId, message);
			if (status === "admitted") {
				entry.senders.push({ deviceId: from.deviceId, name: from.name, messageId, replyTo });
				if (entry.wake && senderTrusted(from.deviceId)) entry.owner.write(`${JSON.stringify({ trusted: { from: from.name, fromId: from.deviceId } })}\n`);
			}
			return status;
		},
		close,
	};
}

export interface IntercomLocalClient {
	/** With `wake`, the daemon signals `onTrusted` when a trusted sender's message arrives; an older daemon never does. */
	register(activationId: string, alias: string, wake?: boolean): Promise<IntercomLocalAnswer>;
	/** With `from`, only that sender's messages, and none unless the person trusts it now. */
	drain(activationId: string, limit?: IntercomDrainLimit, from?: string): Promise<IntercomLocalDrain>;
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
	/** False once the connection ended; it asks the daemon nothing. */
	isOpen(): boolean;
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
export async function connectIntercomLocal(path: string, options: { timeoutMs?: number; onTrusted?(signal: IntercomTrustedSignal): void } = {}): Promise<IntercomLocalClient> {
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
			// Not an answer: it echoes no call, so it must not settle one.
			const signal = (answer as { trusted?: IntercomTrustedSignal } | null)?.trusted;
			if (signal) { options.onTrusted?.(signal); continue; }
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
	const call = <T>(request: Request | { op: "drain"; activationId: string; max?: number; maxBytes?: number; from?: string }): Promise<T> => new Promise<T>((resolve, reject) => {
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
		register: (activationId, alias, wake = false) => call({ op: "register", activationId, alias, wake }),
		drain: (activationId, limit, from) => call({ op: "drain", activationId, ...limit, from }),
		ack: (activationId, batch) => call({ op: "ack", activationId, batch }),
		count: (activationId) => call({ op: "count", activationId }),
		unregister: (activationId) => call({ op: "unregister", activationId }),
		pairStart: () => call({ op: "pair-start" }),
		pairStatus: (pairing) => call({ op: "pair-status", pairing }),
		pairConfirm: (pairing) => call({ op: "pair-confirm", pairing }),
		pairReject: (pairing) => call({ op: "pair-reject", pairing }),
		stop: () => call({ op: "stop" }),
		isOpen: () => socket.writable,
		close: async () => {
			socket.end();
			const timer = setTimeout(() => socket.destroy(), timeoutMs);
			await closed;
			clearTimeout(timer);
		},
	};
}
