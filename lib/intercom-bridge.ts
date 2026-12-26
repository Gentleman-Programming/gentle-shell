// The LAN intercom bridge: two authenticated HTTPS routes over the vendored
// `serve` TLS/HTTP modules. It lists the activations that opted in and delivers
// a message to the passive inbox; it never serves sessions, terminals, files or
// session control, and it opens no UDP listener, so a peer is reached only at
// the address the caller configured.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv4, type Server as NetServer } from "node:net";
import type { PassiveIntercomAdmission } from "./passive-intercom-inbox.ts";
import type { Principal } from "./serve-auth.ts";
import { HttpError, need, readJsonBody, sendError, sendJson } from "./serve-http.ts";
import { createServeListener, type ServeTlsMaterial } from "./serve-tls.ts";

/** The two routes the bridge exposes, and nothing else. */
export const INTERCOM_ROUTES = { list: "/api/intercom/activations", send: "/api/intercom/messages" } as const;

export const INTERCOM_LIMITS = {
	/**
	 * JSON body bound: above the inbox's own 4096-byte text bound, below a flood.
	 * JSON escaping can push a legal 4096-byte text past it (a text of control
	 * characters becomes `\u00XX` six bytes each); that text is refused as too
	 * large, never admitted cut.
	 */
	bodyBytes: 8 * 1024,
	/** A destination is an activation id supplied by the runtime, never a session name. */
	activationIdChars: 128,
};

/** The longest device or machine name: a `pair --for` credential, a `pair --name` and a linked peer's name. */
export const INTERCOM_NAME_CHARS = 32;

/** The destination rule both ends apply: a non-empty activation id of at most `activationIdChars` characters. */
export function isIntercomActivationId(to: unknown): to is string {
	return typeof to === "string" && to.length > 0 && to.length <= INTERCOM_LIMITS.activationIdChars;
}

/** A session on a linked machine; `/` appears in neither a peer name nor a local session id. */
export function formatRemoteRecipient(peer: string, activationId: string): string {
	return `${peer}/${activationId}`;
}

/** The exact id a session registers (`randomUUID()`), the only shape a sender's own activation is taken in. */
const SENDER_ACTIVATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const DEFAULT_HOST = "127.0.0.1";

/** One activation that opted in: what a peer may see, with no endpoint or reachability detail. */
export interface IntercomActivation {
	sessionId: string;
	alias: string;
}

/** Who sent a delivery: the authenticated device, as the bridge's own auth resolved it, never a field of the body. */
export type IntercomSender = Pick<Principal, "deviceId" | "name">;

/** The passive inbox's statuses, and `too-large` for a message the receiver could not read in one piece. */
export type IntercomAdmission = PassiveIntercomAdmission | "too-large";

export interface IntercomInbox {
	/** Queue status only: the passive inbox decides validity, capacity and liveness. `messageId` names the message on both machines. `senderActivationId` is the session that says it wrote it, checked in shape only. */
	admit(activationId: string, message: unknown, from: IntercomSender, messageId: string, senderActivationId?: string): IntercomAdmission;
}

export interface IntercomBridgeOptions {
	/** The address to bind; loopback by default. The caller opts into a LAN address explicitly, and only with `tls`. */
	host?: string;
	port?: number;
	auth: { authenticate(token: string | undefined): Principal | undefined };
	tls?: ServeTlsMaterial;
	inbox: IntercomInbox;
	/** The activations that opted in on this machine. */
	list(): Promise<readonly IntercomActivation[]>;
}

export interface IntercomBridge {
	url: string;
	port: number;
	close(): Promise<void>;
}

const ADMISSION_ANSWERS = {
	admitted: { status: 202, code: "admitted", message: "Queued for passive delivery" },
	inactive: { status: 404, code: "inactive", message: "That activation is not active" },
	"invalid-message": { status: 400, code: "invalid_message", message: "The message must be non-blank text of at most 4096 bytes" },
	full: { status: 409, code: "full", message: "The destination inbox is full" },
	"too-large": { status: 413, code: "too_large", message: "The message is too large to read once escaped" },
} as const satisfies Record<IntercomAdmission, { status: number; code: string; message: string }>;

function bearerToken(req: IncomingMessage): string | undefined {
	const header = req.headers.authorization;
	if (typeof header !== "string") return undefined;
	const [scheme, token] = header.trim().split(/\s+/);
	if (scheme?.toLowerCase() !== "bearer") return undefined;
	return token || undefined;
}

function requestPath(req: IncomingMessage): string {
	return (req.url ?? "").split("?")[0];
}

function requireMethod(req: IncomingMessage, method: string): void {
	if (req.method !== method) throw new HttpError(405, "method_not_allowed", `${requestPath(req)} answers ${method} only`);
}

async function answer(req: IncomingMessage, res: ServerResponse, options: IntercomBridgeOptions): Promise<void> {
	// Authorization first: an unknown route is not even named to a caller without the scope.
	const principal = need(options.auth.authenticate(bearerToken(req)), "intercom");
	const path = requestPath(req);
	if (path === INTERCOM_ROUTES.list) {
		requireMethod(req, "GET");
		const activations = await options.list();
		sendJson(res, 200, { activations: activations.map((a) => ({ sessionId: a.sessionId, alias: a.alias, reachability: "unknown" })) });
		return;
	}
	if (path === INTERCOM_ROUTES.send) {
		requireMethod(req, "POST");
		const body = await readJsonBody(req, INTERCOM_LIMITS.bodyBytes);
		if (!isIntercomActivationId(body.to)) {
			throw new HttpError(400, "invalid_destination", "to must be an activation id");
		}
		// An answer outside ADMISSION_ANSWERS leaves `answer` undefined: the request handler turns that into a plain 500 `internal`.
		const messageId = randomUUID();
		// Any other value is left out, as an older bridge leaves out the whole field: the message still arrives.
		const senderActivationId = typeof body.senderActivationId === "string" && SENDER_ACTIVATION_ID.test(body.senderActivationId) ? body.senderActivationId : undefined;
		const answer = ADMISSION_ANSWERS[options.inbox.admit(body.to, body.text, { deviceId: principal.deviceId, name: principal.name }, messageId, senderActivationId)];
		if (answer.code === "admitted") return sendJson(res, answer.status, { status: answer.code, messageId });
		throw new HttpError(answer.status, answer.code, answer.message);
	}
	throw new HttpError(404, "not_found", "The intercom bridge serves only its list and send routes");
}

function listen(server: NetServer, host: string, port: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const onError = (error: Error) => {
		server.off("listening", onListening);
		reject(error);
	};
	const onListening = () => {
		server.off("error", onError);
		const address = server.address();
		resolve(address && typeof address === "object" ? address.port : port);
	};
	server.once("error", onError);
	server.once("listening", onListening);
	server.listen({ host, port, exclusive: true });
	return promise;
}

/** 127.0.0.0/8, ::1 and localhost: the only hosts that may serve without TLS. */
function isLoopbackHost(host: string): boolean {
	const name = host.toLowerCase();
	return name === "localhost" || name === "::1" || (isIPv4(name) && name.startsWith("127."));
}

function urlHost(host: string): string {
	return host.includes(":") ? `[${host}]` : host;
}

/**
 * Starts the bridge on `host:port` (loopback and an ephemeral port unless the
 * caller says otherwise) and resolves once it is listening. Any host other than
 * loopback requires TLS material; without it the bridge rejects before opening
 * a listener. Closing it ends every open connection.
 */
export async function startIntercomBridge(options: IntercomBridgeOptions): Promise<IntercomBridge> {
	const host = options.host ?? DEFAULT_HOST;
	if (!options.tls && !isLoopbackHost(host)) {
		throw new Error(`The intercom bridge refuses to listen on ${host} without TLS: only loopback (127.0.0.0/8, ::1, localhost) may serve plain HTTP`);
	}
	const listener = createServeListener({
		tls: options.tls,
		setup: (server) => {
			server.on("request", (req, res) => {
				void answer(req, res, options).catch((error: unknown) => {
					const httpError = error instanceof HttpError ? error : new HttpError(500, "internal", "The intercom request failed");
					sendError(res, httpError.status, httpError.code, httpError.message);
				});
			});
		},
	});
	const port = await listen(listener.server, host, options.port ?? 0);
	return {
		url: `${options.tls ? "https" : "http"}://${urlHost(host)}:${port}`,
		port,
		close() {
			const { promise, resolve } = Promise.withResolvers<void>();
			listener.closeAllConnections();
			listener.server.close(() => resolve());
			return promise;
		},
	};
}
