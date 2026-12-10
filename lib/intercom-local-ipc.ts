// The intercom daemon's local registration endpoint: an owner-only unix socket
// speaking JSON lines. A Pi session registers the activation it opted in with,
// counts and drains the messages the LAN bridge admitted for it, and loses every
// registration it made when its connection closes, so a session that is gone is
// neither listed nor reachable and its unread messages are discarded.

import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { INTERCOM_LIMITS, type IntercomSender } from "./intercom-bridge.ts";
import { createPassiveIntercomInbox, type PassiveIntercomAdmission } from "./passive-intercom-inbox.ts";

/**
 * A drain answer carries at most 32 messages of 4096 bytes, JSON-escaped, hence the larger answer bound.
 * A client gives the daemon `callTimeoutMs` to accept its connection and to answer each call.
 */
export const INTERCOM_LOCAL_LIMITS = { requestLineBytes: 1024, answerLineBytes: 1024 * 1024, aliasChars: 64, registrations: 32, callTimeoutMs: 2000 };

/** C0, DEL, C1, bidi and format controls, and line/paragraph separators: an alias is shown to peers verbatim. */
const UNSAFE_ALIAS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;

export type IntercomRegistration = { activationId: string; alias: string };

export type IntercomLocalAnswer = { ok: true } | { ok: false; error: string };
/** One drained message: the sender's device name and id as the bridge authenticated them, and the text. */
export type IntercomLocalMessage = { from: string; fromId: string; text: string };
/** `remaining` answers a capped drain: how many messages stay queued for the next one. */
export type IntercomLocalDrain = { ok: true; messages: IntercomLocalMessage[]; remaining?: number } | { ok: false; error: string };
/** How many messages wait for an activation; counting drains nothing. */
export type IntercomLocalCount = { ok: true; count: number } | { ok: false; error: string };
/** The most a drain returns; the oldest messages go first and the rest stay queued. Bytes count each message as the JSON entry `{from, text}` a reader shows, escapes included. */
export type IntercomDrainLimit = { max: number; maxBytes: number };

export interface IntercomLocalIpc {
	registrations(): IntercomRegistration[];
	/** Routes a bridge delivery to the registered inbox; an unregistered activation is inactive, a delivery without a sender invalid. */
	admit(activationId: string, message: unknown, from: IntercomSender): PassiveIntercomAdmission;
	close(): Promise<void>;
}

type Request = { op: "register"; activationId: string; alias: string } | { op: "drain"; activationId: string; limit?: IntercomDrainLimit } | { op: "count" | "unregister"; activationId: string };

const refuse = (error: string) => ({ ok: false as const, error });
const sameUser = (uid: number) => typeof process.getuid !== "function" || uid === process.getuid();
const alreadyListening = (path: string) => new Error(`An intercom daemon is already listening on ${path}`);
const validSender = (from: unknown): from is IntercomSender => typeof from === "object" && from !== null
	&& typeof (from as IntercomSender).deviceId === "string" && (from as IntercomSender).deviceId !== ""
	&& typeof (from as IntercomSender).name === "string" && (from as IntercomSender).name !== "";

function parseRequest(line: string): Request | string {
	let value: unknown;
	try { value = JSON.parse(line); } catch { return "a request must be one JSON object per line"; }
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "a request must be one JSON object per line";
	const { op, activationId, alias, max, maxBytes } = value as Record<string, unknown>;
	if (op !== "register" && op !== "drain" && op !== "count" && op !== "unregister") return "op must be register, drain, count or unregister";
	// The bridge's own rule for a destination, so every registered id is addressable.
	if (typeof activationId !== "string" || activationId.length === 0 || activationId.length > INTERCOM_LIMITS.activationIdChars) {
		return `activationId must be text of 1 to ${INTERCOM_LIMITS.activationIdChars} characters`;
	}
	if (op === "drain" && (max !== undefined || maxBytes !== undefined)) {
		if (!Number.isSafeInteger(max) || !Number.isSafeInteger(maxBytes) || (max as number) < 1 || (maxBytes as number) < 1) return "max and maxBytes must be positive integers";
		return { op, activationId, limit: { max: max as number, maxBytes: maxBytes as number } };
	}
	if (op !== "register") return { op, activationId };
	if (typeof alias !== "string" || alias.trim() === "" || alias.length > INTERCOM_LOCAL_LIMITS.aliasChars) {
		return `alias must be non-blank text of at most ${INTERCOM_LOCAL_LIMITS.aliasChars} characters`;
	}
	if (UNSAFE_ALIAS.test(alias)) return "alias must not contain control, bidi or line separator characters";
	return { op, activationId, alias: alias.trim() };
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
export async function startIntercomLocalIpc(path: string): Promise<IntercomLocalIpc> {
	if (process.platform === "win32") throw new Error("The intercom local socket is a unix socket; Windows is not supported");
	await claimSocketPath(path);
	// The inbox owns validity and capacity; `senders` runs beside it, one per admitted message, in the same order.
	const entries = new Map<string, { alias: string; owner: Socket; inbox: ReturnType<typeof createPassiveIntercomInbox>; senders: IntercomSender[] }>();
	const connections = new Set<Socket>();

	const release = (socket: Socket) => {
		for (const [id, entry] of entries) if (entry.owner === socket) { entry.inbox.close(); entries.delete(id); }
	};
	const handle = (socket: Socket, request: Request): IntercomLocalAnswer | IntercomLocalDrain | IntercomLocalCount => {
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
		if (request.op === "count") return { ok: true, count: entry.senders.length };
		if (request.op === "drain") {
			const senders = entry.senders.splice(0);
			const messages = entry.inbox.drainLocal().map((text, i) => ({ from: senders[i]!.name, fromId: senders[i]!.deviceId, text }));
			if (!request.limit) return { ok: true, messages };
			// The first message always fits, so a drain makes progress whatever its byte limit.
			const size = (message: IntercomLocalMessage) => Buffer.byteLength(JSON.stringify({ from: message.from, text: message.text }));
			let taken = 0, bytes = 0;
			while (taken < messages.length && taken < request.limit.max && (taken === 0 || bytes + size(messages[taken]!) <= request.limit.maxBytes)) {
				bytes += size(messages[taken++]!);
			}
			// The rest goes back in order with its senders: admission is synchronous, so no delivery interleaves.
			for (const message of messages.slice(taken)) {
				if (entry.inbox.admit(request.activationId, message.text) === "admitted") entry.senders.push({ deviceId: message.fromId, name: message.from });
			}
			return { ok: true, messages: messages.slice(0, taken), remaining: messages.length - taken };
		}
		entry.inbox.close();
		entries.delete(request.activationId);
		return { ok: true };
	};

	const server = createServer({ allowHalfOpen: true }, (socket) => {
		connections.add(socket);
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
				const request = parseRequest(line);
				reply(typeof request === "string" ? refuse(request) : handle(socket, request));
			}
		});
		// Registrations go before the daemon's side closes, so a client that saw the close sees them gone.
		socket.on("end", () => { release(socket); socket.end(); });
		socket.on("error", () => {});
		socket.on("close", () => { release(socket); connections.delete(socket); });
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
		admit: (activationId, message, from) => {
			const entry = entries.get(activationId);
			if (!entry) return "inactive";
			if (!validSender(from)) return "invalid-message";
			const status = entry.inbox.admit(activationId, message);
			if (status === "admitted") entry.senders.push({ deviceId: from.deviceId, name: from.name });
			return status;
		},
		close,
	};
}

export interface IntercomLocalClient {
	register(activationId: string, alias: string): Promise<IntercomLocalAnswer>;
	drain(activationId: string, limit?: IntercomDrainLimit): Promise<IntercomLocalDrain>;
	count(activationId: string): Promise<IntercomLocalCount>;
	unregister(activationId: string): Promise<IntercomLocalAnswer>;
	/** Ends the connection; the daemon drops its registrations before this resolves. */
	close(): Promise<void>;
}

/**
 * Connects a session to the daemon's local socket. Answers arrive in request order.
 * The connection and each call fail after `timeoutMs` instead of waiting on a daemon that stopped answering.
 */
export async function connectIntercomLocal(path: string, options: { timeoutMs?: number } = {}): Promise<IntercomLocalClient> {
	const timeoutMs = options.timeoutMs ?? INTERCOM_LOCAL_LIMITS.callTimeoutMs;
	const silent = () => new Error(`The intercom daemon did not answer within ${timeoutMs} ms`);
	const socket = createConnection(path);
	await new Promise<void>((resolve, reject) => {
		const fail = (error: Error) => { clearTimeout(timer); socket.destroy(); reject(error); };
		const timer = setTimeout(() => fail(silent()), timeoutMs);
		socket.once("error", fail);
		socket.once("connect", () => { clearTimeout(timer); socket.off("error", fail); resolve(); });
	});
	type Pending = { resolve(value: never): void; reject(error: Error): void; timer: NodeJS.Timeout };
	const pending: Pending[] = [];
	const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("error", () => {});
	socket.on("close", () => { for (const call of pending.splice(0)) { clearTimeout(call.timer); call.reject(new Error("The intercom daemon connection closed")); } });
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		if (Buffer.byteLength(buffer) > INTERCOM_LOCAL_LIMITS.answerLineBytes) socket.destroy();
		let answers: never[];
		try { answers = lines.map((line) => JSON.parse(line) as never); } catch { return void socket.destroy(); }
		for (const answer of answers) {
			const call = pending.shift();
			if (call) { clearTimeout(call.timer); call.resolve(answer); }
		}
	});
	// The wire shape: a drain limit travels as flat max and maxBytes fields.
	const call = <T>(request: object): Promise<T> => new Promise<T>((resolve, reject) => {
		if (!socket.writable) return reject(new Error("The intercom daemon connection closed"));
		// Answers are matched by order, so a lost answer would misplace every later one: the connection goes with it.
		const entry: Pending = { resolve: resolve as (value: never) => void, reject, timer: setTimeout(() => {
			pending.splice(pending.indexOf(entry), 1);
			reject(silent());
			socket.destroy();
		}, timeoutMs) };
		pending.push(entry);
		socket.write(`${JSON.stringify(request)}\n`);
	});
	return {
		register: (activationId, alias) => call({ op: "register", activationId, alias }),
		drain: (activationId, limit) => call({ op: "drain", activationId, ...limit }),
		count: (activationId) => call({ op: "count", activationId }),
		unregister: (activationId) => call({ op: "unregister", activationId }),
		close: async () => {
			socket.end();
			const timer = setTimeout(() => socket.destroy(), timeoutMs);
			await closed;
			clearTimeout(timer);
		},
	};
}
