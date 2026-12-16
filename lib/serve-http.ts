// HTTP helpers shared by `gentle-shell serve`'s endpoints: the error type every
// route throws, JSON and SSE answers with the server's security headers,
// bounded JSON and raw bodies, scope checks, and path validation.

import { createHash } from "node:crypto";
import { createWriteStream, realpathSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { hasScope, type Principal, type ServeScope } from "./serve-auth.ts";

export class HttpError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export const SECURITY_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
	"Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
	if (res.headersSent) return;
	const text = JSON.stringify(body);
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), ...SECURITY_HEADERS });
	res.end(text);
}

export function sendError(res: ServerResponse, status: number, code: string, message: string): void {
	sendJson(res, status, { error: { code, message } });
}

/** Starts an SSE answer: headers flushed, Nagle off. */
export function startSse(req: IncomingMessage, res: ServerResponse): void {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no", ...SECURITY_HEADERS });
	res.flushHeaders();
	req.socket.setNoDelay(true);
}

/** One SSE message; `data` is JSON. */
export function sseEvent(event: string, data: unknown, id?: string | number): string {
	return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** The principal when it holds `scope`; 401 without a token, 403 without the scope. */
export function need(principal: Principal | undefined, scope: ServeScope): Principal {
	if (!principal) throw new HttpError(401, "unauthorized", "A valid bearer token is required");
	if (!hasScope(principal, scope)) throw new HttpError(403, "forbidden", `This token lacks the ${scope} scope`);
	return principal;
}

/**
 * The request body as a JSON object, at most `limit` bytes. No timer here: a
 * slow body is bounded by the HTTP server's `requestTimeout` (Node's default, 300 s),
 * which ends the request and with it this read.
 */
export function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
	const { promise, resolve: done, reject } = Promise.withResolvers<Record<string, unknown>>();
	const declared = Number(req.headers["content-length"]);
	if (Number.isFinite(declared) && declared > limit) {
		reject(new HttpError(413, "too_large", `Body over ${limit} bytes`));
		req.resume();
		return promise;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	let over = false;
	req.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > limit) over = true;
		else chunks.push(chunk);
	});
	req.on("error", reject);
	req.on("end", () => {
		if (over) return reject(new HttpError(413, "too_large", `Body over ${limit} bytes`));
		if (size === 0) return done({});
		try {
			const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
			done(value);
		} catch {
			reject(new HttpError(400, "invalid_json", "The body must be one JSON object"));
		}
	});
	return promise;
}

/**
 * Streams a raw request body into a new file (`wx`, so it never follows or
 * replaces anything at `path`), at most `limit` bytes; the file is removed on
 * any failure. Returns its size and sha256 (hex).
 */
export function receiveBodyToFile(req: IncomingMessage, path: string, limit: number, mode: number): Promise<{ size: number; sha256: string }> {
	const { promise, resolve: done, reject } = Promise.withResolvers<{ size: number; sha256: string }>();
	const declared = Number(req.headers["content-length"]);
	if (Number.isFinite(declared) && declared > limit) {
		req.resume();
		reject(new HttpError(413, "too_large", `Body over ${limit} bytes`));
		return promise;
	}
	const hash = createHash("sha256");
	let size = 0;
	let failed = false;
	let opened = false;
	const out = createWriteStream(path, { flags: "wx", mode });
	out.on("open", () => { opened = true; });
	const fail = (error: Error) => {
		if (failed) return;
		failed = true;
		req.unpipe(out);
		req.resume();
		out.destroy();
		out.once("close", () => {
			if (opened) rmSync(path, { force: true });
			reject(error);
		});
	};
	req.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > limit) return fail(new HttpError(413, "too_large", `Body over ${limit} bytes`));
		hash.update(chunk);
	});
	req.on("aborted", () => fail(new HttpError(400, "aborted", "The upload was cut short")));
	req.on("error", (error) => fail(error));
	out.on("error", (error) => fail(error));
	out.on("close", () => { if (!failed) done({ size, sha256: hash.digest("hex") }); });
	req.pipe(out);
	return promise;
}

/** A path from a request: absolute, no NUL, at most 4096 characters; normalized (`..` resolved lexically). */
export function absolutePath(value: unknown, name = "path"): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.includes("\0") || !isAbsolute(value)) {
		throw new HttpError(400, "invalid_path", `${name} must be an absolute path on the server`);
	}
	return resolve(value);
}

/** An existing folder, symlinks resolved. */
export function realDirectory(cwd: unknown): string {
	if (typeof cwd !== "string" || cwd.length === 0 || cwd.length > 4096 || cwd.includes("\0") || !isAbsolute(cwd)) {
		throw new HttpError(400, "invalid_cwd", "cwd must be an absolute path to a folder");
	}
	try {
		const real = realpathSync(cwd);
		if (!statSync(real).isDirectory()) throw new Error("not a folder");
		return real;
	} catch {
		throw new HttpError(400, "invalid_cwd", "cwd must be an absolute path to an existing folder");
	}
}

/** A file system error as the HTTP answer a client can act on. */
export function fsHttpError(error: unknown, path: string): HttpError {
	if (error instanceof HttpError) return error;
	const code = (error as NodeJS.ErrnoException)?.code;
	switch (code) {
		case "ENOENT": return new HttpError(404, "not_found", `${path} does not exist`);
		case "ENOTDIR": return new HttpError(400, "not_a_directory", `A part of ${path} is not a folder`);
		case "EISDIR": return new HttpError(400, "is_a_directory", `${path} is a folder`);
		case "EACCES":
		case "EPERM": return new HttpError(403, "permission_denied", `The server user may not access ${path}`);
		case "EEXIST": return new HttpError(409, "exists", `${path} already exists`);
		case "ENOTEMPTY": return new HttpError(409, "not_empty", `${path} is not empty`);
		case "EXDEV": return new HttpError(409, "cross_device", "Source and destination are on different file systems");
		case "EINVAL": return new HttpError(400, "invalid_operation", `The operation is not possible on ${path}`);
		case "ENAMETOOLONG": return new HttpError(400, "invalid_path", `${path} is too long`);
		case "ELOOP": return new HttpError(400, "symlink_loop", `${path} has too many levels of symbolic links`);
		case "ENOSPC": return new HttpError(507, "no_space", "The server's disk is full");
		default: return new HttpError(500, "fs_error", `${code ?? "error"} on ${path}`);
	}
}

/** Whether the principal is the given device or holds `admin`. */
export function ownsOrAdmin(principal: Principal, deviceId: string): boolean {
	return principal.deviceId === deviceId || hasScope(principal, "admin");
}
