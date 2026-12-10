// The intercom daemon's local registration endpoint: an owner-only unix socket
// speaking JSON lines. A Pi session registers the activation it opted in with,
// drains the messages the LAN bridge admitted for it, and loses every
// registration it made when its connection closes, so a session that is gone is
// neither listed nor reachable and its unread messages are discarded.

import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { INTERCOM_LIMITS } from "./intercom-bridge.ts";
import { createPassiveIntercomInbox, type PassiveIntercomAdmission } from "./passive-intercom-inbox.ts";

/** A drain answer carries at most 32 messages of 4096 bytes, JSON-escaped, hence the larger answer bound. */
export const INTERCOM_LOCAL_LIMITS = { requestLineBytes: 1024, answerLineBytes: 1024 * 1024, aliasChars: 64 };

export type IntercomRegistration = { activationId: string; alias: string };

export type IntercomLocalAnswer = { ok: true } | { ok: false; error: string };
/** `remaining` answers a capped drain: how many messages stay queued for the next one. */
export type IntercomLocalDrain = { ok: true; messages: string[]; remaining?: number } | { ok: false; error: string };
/** The most a drain returns; the oldest messages go first and the rest stay queued. */
export type IntercomDrainLimit = { max: number; maxBytes: number };

export interface IntercomLocalIpc {
	registrations(): IntercomRegistration[];
	/** Routes a bridge delivery to the registered inbox; an unregistered activation is inactive. */
	admit(activationId: string, message: unknown): PassiveIntercomAdmission;
	close(): Promise<void>;
}

type Request = { op: "register"; activationId: string; alias: string } | { op: "drain"; activationId: string; limit?: IntercomDrainLimit } | { op: "unregister"; activationId: string };

const refuse = (error: string) => ({ ok: false as const, error });
const sameUser = (uid: number) => typeof process.getuid !== "function" || uid === process.getuid();
const alreadyListening = (path: string) => new Error(`An intercom daemon is already listening on ${path}`);

function parseRequest(line: string): Request | string {
	let value: unknown;
	try { value = JSON.parse(line); } catch { return "a request must be one JSON object per line"; }
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "a request must be one JSON object per line";
	const { op, activationId, alias, max, maxBytes } = value as Record<string, unknown>;
	if (op !== "register" && op !== "drain" && op !== "unregister") return "op must be register, drain or unregister";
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
	const entries = new Map<string, { alias: string; owner: Socket; inbox: ReturnType<typeof createPassiveIntercomInbox> }>();
	const connections = new Set<Socket>();

	const release = (socket: Socket) => {
		for (const [id, entry] of entries) if (entry.owner === socket) { entry.inbox.close(); entries.delete(id); }
	};
	const handle = (socket: Socket, request: Request): IntercomLocalAnswer | IntercomLocalDrain => {
		const entry = entries.get(request.activationId);
		if (request.op === "register") {
			if (entry) return refuse("activationId is already registered");
			if ([...entries.values()].some((other) => other.alias === request.alias)) return refuse("alias is already registered");
			entries.set(request.activationId, { alias: request.alias, owner: socket, inbox: createPassiveIntercomInbox(request.activationId) });
			return { ok: true };
		}
		if (entry?.owner !== socket) return refuse("activationId is not registered on this connection");
		if (request.op === "drain") {
			const messages = [...entry.inbox.drainLocal()];
			if (!request.limit) return { ok: true, messages };
			// The first message always fits, so a drain makes progress whatever its byte limit.
			let taken = 0, bytes = 0;
			while (taken < messages.length && taken < request.limit.max && (taken === 0 || bytes + Buffer.byteLength(messages[taken]!) <= request.limit.maxBytes)) {
				bytes += Buffer.byteLength(messages[taken++]!);
			}
			// The rest goes back in order: admission is synchronous, so no delivery interleaves.
			for (const message of messages.slice(taken)) entry.inbox.admit(request.activationId, message);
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
		admit: (activationId, message) => entries.get(activationId)?.inbox.admit(activationId, message) ?? "inactive",
		close,
	};
}

export interface IntercomLocalClient {
	register(activationId: string, alias: string): Promise<IntercomLocalAnswer>;
	drain(activationId: string, limit?: IntercomDrainLimit): Promise<IntercomLocalDrain>;
	unregister(activationId: string): Promise<IntercomLocalAnswer>;
	/** Ends the connection; the daemon drops its registrations before this resolves. */
	close(): Promise<void>;
}

/** Connects a session to the daemon's local socket. Answers arrive in request order. */
export async function connectIntercomLocal(path: string): Promise<IntercomLocalClient> {
	const socket = createConnection(path);
	await new Promise<void>((resolve, reject) => {
		socket.once("error", reject);
		socket.once("connect", () => { socket.off("error", reject); resolve(); });
	});
	const pending: Array<{ resolve(value: never): void; reject(error: Error): void }> = [];
	const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("error", () => {});
	socket.on("close", () => { for (const call of pending.splice(0)) call.reject(new Error("The intercom daemon connection closed")); });
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		if (Buffer.byteLength(buffer) > INTERCOM_LOCAL_LIMITS.answerLineBytes) socket.destroy();
		let answers: never[];
		try { answers = lines.map((line) => JSON.parse(line) as never); } catch { return void socket.destroy(); }
		for (const answer of answers) pending.shift()?.resolve(answer);
	});
	// The wire shape: a drain limit travels as flat max and maxBytes fields.
	const call = <T>(request: object): Promise<T> => new Promise<T>((resolve, reject) => {
		if (!socket.writable) return reject(new Error("The intercom daemon connection closed"));
		pending.push({ resolve: resolve as (value: never) => void, reject });
		socket.write(`${JSON.stringify(request)}\n`);
	});
	return {
		register: (activationId, alias) => call({ op: "register", activationId, alias }),
		drain: (activationId, limit) => call({ op: "drain", activationId, ...limit }),
		unregister: (activationId) => call({ op: "unregister", activationId }),
		close: async () => { socket.end(); await closed; },
	};
}
