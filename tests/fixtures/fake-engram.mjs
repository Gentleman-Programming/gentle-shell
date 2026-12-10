#!/usr/bin/env node
// A fake `engram` for the vault tests. The first argument is a JSON config
// path; the rest is the real argument vector (`vault serve --stdio` or
// `vault ssh <entry> -- <command>`). Every observation is appended as one JSON
// line to config.log so a test can assert exactly what the program received.
//
// The serve side speaks stdio protocol version 2 (Engram docs/VAULT.md,
// "Driving the broker from a harness"): passphrase line, channel key line,
// then `<mac> <json>` lines in both directions.
import { createHmac } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [configPath, ...argv] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const record = (value) => appendFileSync(config.log, `${JSON.stringify(value)}\n`);
const REQUEST_LABEL = "engram-vault-stdio req\n";
const REPLY_LABEL = "engram-vault-stdio resp\n";

if (argv[0] === "vault" && argv[1] === "ssh") {
	record({ kind: "ssh", argv, token: process.env.ENGRAM_VAULT_SESSION ?? null, sshAuthSock: process.env.SSH_AUTH_SOCK ?? null, pid: process.pid });
	// config.sshIgnoreTerm ignores the first polite signal (POSIX; on Windows a kill always terminates).
	if (config.sshIgnoreTerm) process.on("SIGTERM", () => {});
	if (config.refuse) {
		process.stderr.write(`engram vault: ${config.refuse}\n`);
		process.exit(1);
	}
	const token = process.env.ENGRAM_VAULT_SESSION ?? "";
	// config.sshPrintToken makes the remote side print the token on both streams.
	const extra = config.sshPrintToken ? `token=${token}\n` : "";
	if (config.sshHang) setInterval(() => {}, 1000);
	else if (config.sshBig) {
		// config.sshBig lines of 100 bytes on each stream, each ending with a marker line.
		process.stdout.write(`${`${"o".repeat(99)}\n`.repeat(config.sshBig)}STDOUT-END\n`);
		process.stderr.write(`${`${"e".repeat(99)}\n`.repeat(config.sshBig)}STDERR-END\n`);
		process.exitCode = config.sshExit ?? 0;
	} else if (config.sshTokenAtCut) {
		// A long stdout whose last config.sshTokenAtCut characters start 50
		// characters before the end of the token: a tail of that size begins
		// mid-token.
		process.stdout.write(`${"A".repeat(3 * config.sshTokenAtCut)}${token}${"B".repeat(config.sshTokenAtCut - 50)}`);
	} else {
		process.stdout.write((config.sshStdout ?? "") + extra);
		process.stderr.write((config.sshStderr ?? "") + extra);
		process.exitCode = config.sshExit ?? 0;
	}
} else if (argv[0] === "vault" && argv[1] === "serve" && argv[2] === "--stdio") {
	record({ kind: "serve", argv, sshAuthSock: process.env.SSH_AUTH_SOCK ?? null, sessionEnv: process.env.ENGRAM_VAULT_SESSION ?? null, pid: process.pid });
	const sessions = new Map();
	const grants = new Map();
	let lineNumber = 0;
	let passphrase;
	let key;
	let lastId = 0;
	let held;
	// config.tamper[op] (or config.tamperReady) makes that answer "nomac" (bare
	// JSON), "badmac" (a wrong mac) or "reqlabel" (signed with the request label).
	let tamper;
	const sign = (label, json) => createHmac("sha256", key).update(label).update(json).digest("hex");
	const reply = (value) => {
		const json = JSON.stringify(value);
		if (tamper === "nomac") return process.stdout.write(`${json}\n`);
		const mac = tamper === "badmac" ? "0".repeat(64) : sign(tamper === "reqlabel" ? REQUEST_LABEL : REPLY_LABEL, json);
		process.stdout.write(`${mac} ${json}\n`);
	};
	const lines = createInterface({ input: process.stdin });
	lines.on("line", (line) => {
		record({ kind: "stdin", line });
		lineNumber += 1;
		if (lineNumber === 1) {
			passphrase = line;
			return;
		}
		if (lineNumber === 2) {
			if (!/^[0-9a-f]{64}$/.test(line)) {
				process.stdout.write(`${JSON.stringify({ error: "the channel key must be 64 lowercase hex characters (32 random bytes)" })}\n`);
				process.exit(1);
			}
			key = Buffer.from(line, "hex");
			if (config.silentReady) return;
			tamper = config.tamperReady;
			if (!config.anyPassphrase && passphrase !== config.passphrase) {
				reply({ error: "wrong passphrase" });
				process.exit(1);
			}
			// Like the Go broker: one broker per vault. config.lockFile stands for
			// the vault's broker lock; it is released when the process exits.
			if (config.lockFile) {
				if (existsSync(config.lockFile)) {
					reply({ error: "a broker is already running for this vault" });
					process.exit(1);
				}
				writeFileSync(config.lockFile, String(process.pid));
				process.on("exit", () => rmSync(config.lockFile, { force: true }));
			}
			reply({ ready: true, socket: config.socket, dir: config.dir });
			tamper = undefined;
			return;
		}
		const match = /^([0-9a-f]{64}) (.*)$/s.exec(line);
		const verified = match !== null && match[1] === sign(REQUEST_LABEL, match[2]);
		record({ kind: "request", verified, json: match?.[2] ?? null });
		if (!verified) {
			reply({ id: 0, ok: false, error: "the request is not authenticated with the channel key" });
			return;
		}
		const request = JSON.parse(match[2]);
		if (!Number.isInteger(request.id) || request.id <= lastId) {
			reply({ id: 0, ok: false, error: "the request id must be an integer greater than every id already used on this channel" });
			return;
		}
		lastId = request.id;
		if (config.exitOnOp === request.op) process.exit(3);
		if (config.silentOp === request.op) return;
		let answer;
		switch (request.op) {
			case "session": {
				if (!/^[0-9a-f]{64}$/.test(request.token_sha256 ?? "")) {
					answer = { id: request.id, ok: false, error: "token_sha256 must be the SHA-256 of the session token, as 64 lowercase hex characters" };
					break;
				}
				// The Go broker refuses a second session under the same name.
				if (sessions.has(request.name)) { answer = { id: request.id, ok: false, error: `a session named ${JSON.stringify(request.name)} already exists` }; break; }
				sessions.set(request.name, request.token_sha256);
				answer = { id: request.id, ok: true };
				break;
			}
			case "grant":
			case "revoke": {
				if (!sessions.has(request.session)) { answer = { id: request.id, ok: false, error: "unknown session" }; break; }
				const set = grants.get(request.session) ?? new Set();
				if (request.op === "grant") set.add(request.entry); else set.delete(request.entry);
				grants.set(request.session, set);
				answer = { id: request.id, ok: true };
				break;
			}
			case "grants":
				answer = { id: request.id, ok: true, sessions: [...grants].map(([name, set]) => ({ name, entries: [...set], ...(config.changed ? { changed: config.changed.filter((entry) => set.has(entry)) } : {}) })) };
				break;
			case "entries":
				answer = { id: request.id, ok: true, entries: config.entries ?? [] };
				break;
			default:
				answer = { id: request.id, ok: false, error: `unknown op ${request.op}` };
		}
		// reverseFirstPair answers the first two requests in reverse order.
		if (config.reverseFirstPair && held === undefined) { held = answer; return; }
		tamper = config.tamper?.[request.op];
		reply(answer);
		tamper = undefined;
		if (held && held !== "done") { reply(held); held = "done"; }
		// config.unsolicitedAfter sends a verified answer to an id nobody asked.
		if (config.unsolicitedAfter === request.op) reply({ id: request.id + 100, ok: true });
	});
	lines.on("close", () => {
		record({ kind: "eof" });
		// config.ignoreEof keeps running after end of file (only a kill stops it);
		// config.exitDelayMs exits that long after it.
		if (config.ignoreEof) setInterval(() => {}, 1000);
		else if (config.exitDelayMs) setTimeout(() => process.exit(0), config.exitDelayMs);
		else process.exit(0);
	});
} else {
	process.stderr.write(`fake engram: unexpected arguments ${JSON.stringify(argv)}\n`);
	process.exit(2);
}
