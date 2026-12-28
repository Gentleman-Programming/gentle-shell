// Pairing two machines from their sessions (#3664 W6 T2a; S1, S5, D1). On B, the
// machine being linked to, `runIntercomPairFlow` makes sure the daemon serves (it
// starts `gentle-shell intercom serve --while-sessions` on the address the owner
// types when none answers), starts a pairing over the local socket, shows the code
// and then the three words, and asks the owner to confirm or reject. On A,
// `runIntercomLinkFlow` takes B's code in a hidden field, shows the same words and
// stores the peer once both owners confirmed. The code, the words and the
// credential stay in the dialogs and the peers file: each flow answers only with an
// outcome whose text names none of them, so it may reach a note or a model.
// On Tailscale (T2b), B offers its tailnet address and INTERCOM_DEFAULT_PORT to
// serve on, and A picks B from the online devices of its own tailnet; the pair proof
// still decides whether the device picked is the machine that shows the code.
// B's code screen says where it serves; the owner may move a serve a session started to another address (S13).
// A asks which name to store B under once B answered, offering the name B sent when it is a plain one (S15).

import { spawn, type ChildProcess } from "node:child_process";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { GENTLE_SHELL_CONFIG_HOME_ENV } from "./agent-home.ts";
import { INTERCOM_NAME_CHARS } from "./intercom-bridge.ts";
import { checkedAddress, intercomMachineName, showAddress } from "./intercom-cli.ts";
import type { IntercomPairingStatus } from "./intercom-daemon.ts";
import { connectIntercomLocal, type IntercomLocalClient } from "./intercom-local-ipc.ts";
import { startIntercomLink, type IntercomLinkOutcome } from "./intercom-pairing.ts";
import type { IntercomTailnet } from "./intercom-tailscale.ts";

export type IntercomPairUi = Pick<ExtensionUIContext, "select" | "input" | "custom" | "notify">;
/** This machine's tailnet, or undefined without Tailscale (see readIntercomTailnet). */
export type IntercomTailnetReader = () => Promise<IntercomTailnet | undefined>;

/** The port B serves on when its owner keeps the Tailscale address offered, and A assumes unless told otherwise. */
export const INTERCOM_DEFAULT_PORT = 8443;

/** How a pairing ended. `text` names no code, word or credential. */
export interface IntercomPairOutcome {
	status: "linked" | "rejected" | "expired" | "unverified" | "cancelled" | "failed";
	text: string;
}

// lib/ and its generated runtime/ copy both sit one level under the package root (as tower-open launches it).
const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "gentle-shell.mjs");
const MATCH = "Yes, they match: link";
const DIFFER = "No, they differ: reject";
const CANCEL = "Cancel pairing";
const TYPE_ADDRESS = "Type an address";
const ANOTHER_ADDRESS = "Serve on another address";
/** Every address prompt says it (S13): the Tailscale address offered is no use to a machine outside the tailnet. */
const LAN_HINT = "if the other machine is not on your tailnet, type this machine's LAN address";
const ADDRESS_PLACEHOLDER = "this machine's Tailscale or LAN address and a free port";
/** Said again before the name prompt when the name typed is not a plain one. */
const NAME_RULE = "Use 1-32 letters, digits, dots, dashes, or underscores. ";
/** How often B asks its daemon whether the other machine redeemed or decided. */
const POLL_MS = 500;
/** How long B waits for a daemon it started to answer on the local socket. */
const READY_MS = 10_000;
/** A name the other machine chose is shown only when it is a plain credential name. */
const PLAIN_NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${INTERCOM_NAME_CHARS - 1}}$`);

const outcome = (status: IntercomPairOutcome["status"], text: string): IntercomPairOutcome => ({ status, text });
const CANCELLED = outcome("cancelled", "Pairing cancelled; nothing was saved.");
/** This machine's owner rejected. */
export const REJECTED_HERE = outcome("rejected", "Pairing rejected; nothing was saved.");
const REJECTED_THERE = outcome("rejected", "The other machine rejected the pairing; nothing was saved.");
const EXPIRED = outcome("expired", "The pairing expired; nothing was saved.");
const LOST = outcome("failed", "The intercom daemon stopped answering; the pairing ended and nothing was saved.");
const wordsBlock = (words: string[]) => `\n\n    ${words.join(" · ")}\n\n`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The launcher and home selector a session's serve runs with: only an isolated session has a config home marker, and
 * `--isolated` gives that home its config home next to it; any other session's home is passed as `--home`.
 */
const serveLauncher = (env: NodeJS.ProcessEnv, agentHome: string) => [LAUNCHER, ...(env[GENTLE_SHELL_CONFIG_HOME_ENV] ? ["--isolated"] : ["--home", agentHome])];

/**
 * Starts this machine's daemon the way a session does (D1): detached, quiet, stopping once no session uses it.
 * It runs in the session's own home (see serveLauncher).
 */
export function spawnIntercomServe(address: string, env: NodeJS.ProcessEnv, agentHome: string): ChildProcess {
	const child = spawn(process.execPath, [...serveLauncher(env, agentHome), "intercom", "serve", "--bind", address, "--while-sessions"], { detached: true, stdio: "ignore", env, windowsHide: true });
	child.on("error", () => {});
	child.unref();
	return child;
}

/**
 * The serve command a message names for the user to type (S14): the node and launcher this session runs from, in its home,
 * as spawnIntercomServe runs them, never a `gentle-shell` on the PATH that may be another installed version.
 */
export function intercomServeCommand(env: NodeJS.ProcessEnv, agentHome: string): string {
	const words = [process.execPath, ...serveLauncher(env, agentHome)].map((word) => (/^[\w./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`));
	return `${words.join(" ")} intercom serve --bind <host:port>`;
}

export function parseAddress(address: string): { host: string; port: number } | { error: string } {
	try {
		return checkedAddress(address, "the address", 1);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** The daemon's local socket, starting the daemon as askedServeClient does when none answers. */
async function daemonClient(socketPath: string, ui: IntercomPairUi, serve: (address: string) => void, tailnet?: IntercomTailnetReader): Promise<IntercomLocalClient | IntercomPairOutcome> {
	const running = await connectIntercomLocal(socketPath).catch(() => undefined);
	return running ?? askedServeClient(socketPath, ui, serve, tailnet);
}

/**
 * The daemon's local socket once `serve` started one on the address the owner types; pairing and `/gentle:intercom on`
 * (S14) start it this way. On Tailscale, Enter keeps this machine's tailnet address and the default port.
 */
export async function askedServeClient(socketPath: string, ui: Pick<IntercomPairUi, "input">, serve: (address: string) => void, tailnet?: IntercomTailnetReader): Promise<IntercomLocalClient | IntercomPairOutcome> {
	const self = (await tailnet?.())?.self;
	const offered = self === undefined ? undefined : showAddress(self, INTERCOM_DEFAULT_PORT);
	// The title names the default too: Pi's input dialog does not show the placeholder.
	const kept = offered ? `${offered}, this machine's Tailscale address` : undefined;
	const typed = (await ui.input(`Intercom is not serving on this machine. Address to serve on, as host:port${kept ? ` (Enter for ${kept})` : ""}; ${LAN_HINT}`, kept ? `Enter keeps ${kept}` : ADDRESS_PLACEHOLDER))?.trim();
	if (typed === undefined || (typed === "" && offered === undefined)) return CANCELLED;
	return servedClient(socketPath, typed || offered!, serve);
}

/** The daemon's local socket once `serve` started one on `chosen` and it answers. */
export async function servedClient(socketPath: string, chosen: string, serve: (address: string) => void): Promise<IntercomLocalClient | IntercomPairOutcome> {
	const address = parseAddress(chosen);
	if ("error" in address) return outcome("failed", address.error);
	serve(chosen);
	for (const deadline = Date.now() + READY_MS; ;) {
		const client = await connectIntercomLocal(socketPath).catch(() => undefined);
		if (client) return client;
		if (Date.now() >= deadline) return outcome("failed", `Intercom did not start serving on ${chosen}. Check that the address is this machine's and that the port is free.`);
		await sleep(100);
	}
}

/**
 * Moves a serve a session started to `chosen` (S13): asked over `client`, it stops through its own idle path, and once its
 * socket no longer answers `serve` starts one on `chosen`. A serve its owner started refuses and keeps serving. `client` is closed.
 */
export async function movedClient(client: IntercomLocalClient, socketPath: string, chosen: string, serve: (address: string) => void): Promise<IntercomLocalClient | IntercomPairOutcome> {
	const address = parseAddress(chosen);
	if ("error" in address) return outcome("failed", address.error);
	const stopped = await client.stop().catch((error: Error) => ({ ok: false as const, error: error.message }));
	await client.close();
	if ("error" in stopped) return outcome("failed", `Intercom could not move to ${chosen}: ${stopped.error}.`);
	for (const deadline = Date.now() + READY_MS; ;) {
		const still = await connectIntercomLocal(socketPath).catch(() => undefined);
		if (!still) break;
		await still.close();
		if (Date.now() >= deadline) return outcome("failed", `Intercom kept serving here, so it did not move to ${chosen}.`);
		await sleep(100);
	}
	return servedClient(socketPath, chosen, serve);
}

/**
 * Shows a dialog while the pairing stays as `open` says; once it changes (or the daemon stops answering) the dialog
 * is dismissed and the new status returned. An answer given first is returned instead.
 */
async function shownWhile<T>(dialog: (signal: AbortSignal) => Promise<T>, status: () => Promise<IntercomPairingStatus | undefined>, open: (status: IntercomPairingStatus) => boolean): Promise<{ answer: T } | { status: IntercomPairingStatus | undefined }> {
	const controller = new AbortController();
	const shown = dialog(controller.signal).then((answer) => ({ answer }));
	for (;;) {
		const answered = await Promise.race([shown, sleep(POLL_MS).then(() => undefined)]);
		if (answered) return answered;
		const now = await status();
		if (now === undefined || !open(now)) {
			controller.abort();
			await shown;
			return { status: now };
		}
	}
}

/** The other machine's name as B shows it: undefined unless it is a plain credential name. */
export const intercomRequester = (status: IntercomPairingStatus | undefined) => (PLAIN_NAME.test(status?.requester ?? "") ? status!.requester : undefined);

/** Why B could not start a pairing on its daemon. */
export const intercomPairStartFailed = (error: string) => outcome("failed", error.startsWith("op must be ")
	? "The intercom daemon running here is too old to pair from a session; restart it and try again."
	: `Pairing could not start: ${error}.`);

/** How B's pairing ended, from its last status (undefined: the daemon stopped answering). */
export function ended(status: IntercomPairingStatus | undefined, requester: string): IntercomPairOutcome {
	if (status === undefined) return LOST;
	if (status.state === "active") return outcome("linked", `Linked with ${requester}.${status.replaces ? " The credential it held before was revoked; if you trusted it, trust it again." : ""}`);
	if (status.state === "rejected") return REJECTED_THERE;
	if (status.state === "burned") return outcome("failed", "Too many wrong pairing codes were tried, so the code was burned and nothing was saved. Start a new pairing.");
	if (status.state === "too_many_devices") return outcome("failed", "This machine holds too many intercom credentials; revoke one with `gentle-shell intercom revoke` and pair again.");
	return EXPIRED;
}

type PairFlowInput = { socketPath: string; ui: IntercomPairUi; serve: (address: string) => void; tailnet?: IntercomTailnetReader };

/**
 * B: shows a code and the address it serves on, then the words once the other machine redeemed it, and asks its owner to
 * confirm or reject. On the code screen the owner may move the serve to another address (S13); the pairing starts again there.
 */
export async function runIntercomPairFlow(input: PairFlowInput): Promise<IntercomPairOutcome> {
	let client = await daemonClient(input.socketPath, input.ui, input.serve, input.tailnet);
	while ("pairStart" in client) client = await pairOn(client, input);
	return client;
}

/** One pairing on `client`: its outcome, or the client of the serve the owner moved to. */
async function pairOn(client: IntercomLocalClient, input: PairFlowInput): Promise<IntercomLocalClient | IntercomPairOutcome> {
	const { ui } = input;
	try {
		const started = await client.pairStart().catch((error: Error) => ({ ok: false as const, error: error.message }));
		if ("error" in started) return intercomPairStartFailed(started.error);
		const id = started.pairing;
		const status = () => client.pairStatus(id).then((answer) => (answer.ok ? answer.status : undefined), () => undefined);
		const reject = () => client.pairReject(id).catch(() => undefined);
		const address = started.host === "0.0.0.0" || started.host === "::" ? `<this machine's address>:${started.port}` : showAddress(started.host, started.port);
		const until = new Date(started.expiresAt).toTimeString().slice(0, 5);
		const redeemed = await shownWhile(
			(signal) => ui.select(`Pairing code: ${started.code}\n\nServing on ${address}. On the other machine run /gentle:intercom link ${address} and type this code there. It works once, until ${until}.\nWaiting for the other machine…`, [CANCEL, ANOTHER_ADDRESS], { signal }),
			status, (now) => now.state === "waiting");
		if ("answer" in redeemed) {
			await reject();
			if (redeemed.answer !== ANOTHER_ADDRESS) return CANCELLED;
			const typed = (await ui.input(`Address to serve on instead of ${address}, as host:port; ${LAN_HINT}`, ADDRESS_PLACEHOLDER))?.trim();
			if (!typed) return CANCELLED;
			return movedClient(client, input.socketPath, typed, input.serve);
		}
		const requester = intercomRequester(redeemed.status) ?? "the other machine";
		if (redeemed.status?.state !== "confirming") return ended(redeemed.status, requester);
		const decided = await shownWhile(
			(signal) => ui.select(`${requester} wants to link to this machine.${redeemed.status!.replaces ? " This replaces the credential it already holds here." : ""} Do these words match its screen?${wordsBlock(redeemed.status!.words ?? [])}Choose No if they differ or you did not start this pairing.`, [MATCH, DIFFER], { signal }),
			status, (now) => now.state === "confirming");
		if ("status" in decided) return ended(decided.status, requester);
		if (decided.answer !== MATCH) {
			await reject();
			return REJECTED_HERE;
		}
		let now = await client.pairConfirm(id).then((answer) => (answer.ok ? answer.status : undefined), () => undefined);
		if (now?.state === "confirming") ui.notify(`Waiting for the owner of ${requester} to confirm…`, "info");
		while (now?.state === "confirming") {
			await sleep(POLL_MS);
			now = await status();
		}
		return ended(now, requester);
	} finally {
		// A pairing still open ends as expired with the connection that started it.
		await client.close();
	}
}

type Theme = { fg(color: string, text: string): string };

/** A hidden one-line field: each typed character shows as a dot. */
class MaskedCodeInput implements Component {
	private value = "";
	private finished = false;
	private readonly theme: Theme;
	private readonly done: (code: string | undefined) => void;
	private readonly requestRender: () => void;
	constructor(theme: Theme, done: (code: string | undefined) => void, requestRender: () => void) {
		this.theme = theme;
		this.done = done;
		this.requestRender = requestRender;
	}
	render(width: number): string[] {
		return [
			this.theme.fg("accent", "Pairing code from the other machine's screen (hidden as you type)"),
			`> ${"•".repeat(this.value.length)}`,
			this.theme.fg("dim", "Enter to continue · Esc to cancel"),
		].map((line) => truncateToWidth(line, width));
	}
	handleInput(data: string): void {
		if (this.finished) return;
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.escape)) {
			this.finished = true;
			return this.done(matchesKey(data, Key.enter) ? this.value : undefined);
		}
		if (matchesKey(data, Key.backspace)) this.value = this.value.slice(0, -1);
		else {
			// A paste arrives in one chunk, between bracketed-paste markers.
			const typed = data.replace(/\x1b\[20[01]~/g, "");
			if (!/^[\x20-\x7e]+$/.test(typed)) return;
			this.value = (this.value + typed).slice(0, INTERCOM_NAME_CHARS);
		}
		this.requestRender();
	}
	invalidate(): void {}
}

/** The name A stores B under when its owner keeps the suggestion. */
export function suggestedName(host: string): string {
	if (isIP(host)) return `peer-${host.replace(/[^A-Za-z0-9]+/g, "-")}`.slice(0, INTERCOM_NAME_CHARS).replace(/-+$/, "");
	return host.split(".")[0]!.replace(/[^A-Za-z0-9._-]/g, "").slice(0, INTERCOM_NAME_CHARS) || "peer";
}

/**
 * A's pick among the online devices of its own tailnet, with the port B serves on: undefined when there is none to
 * pick from or the owner chose to type an address.
 */
async function tailnetAddress(ui: IntercomPairUi, tailnet: IntercomTailnetReader | undefined): Promise<{ address: string; name: string } | "cancelled" | undefined> {
	const devices = (await tailnet?.())?.peers ?? [];
	if (devices.length === 0) return undefined;
	const labels = devices.map((device) => `${device.name}  ${device.ipv4}${device.dnsName ? `  (${device.dnsName})` : ""}`);
	const choice = await ui.select("Machine to link, from your Tailscale devices (this tailnet's, online)", [...labels, TYPE_ADDRESS]);
	if (choice === undefined) return "cancelled";
	const device = devices[labels.indexOf(choice)];
	if (!device) return undefined;
	// Each title names its default or hint too: Pi's input dialog does not show the placeholder.
	const port = await ui.input(`Intercom port on ${device.name}, shown on its pairing screen (Enter for ${INTERCOM_DEFAULT_PORT})`, `Enter keeps ${INTERCOM_DEFAULT_PORT}`);
	if (port === undefined) return "cancelled";
	return { address: `${device.ipv4}:${port.trim() || INTERCOM_DEFAULT_PORT}`, name: device.name };
}

/**
 * A: takes B's code in a hidden field, asks which name to store B under (Enter keeps the name B sent, or else one made from
 * its address or device), shows the words, and stores B once both owners confirmed.
 */
export async function runIntercomLinkFlow(input: { agentHome: string; ui: IntercomPairUi; address?: string; tailnet?: IntercomTailnetReader }): Promise<IntercomPairOutcome> {
	const { ui } = input;
	const found = input.address === undefined ? await tailnetAddress(ui, input.tailnet) : undefined;
	if (found === "cancelled") return CANCELLED;
	const typed = (found?.address ?? input.address ?? await ui.input("Address of the machine to link, as host:port, shown on its pairing screen", "shown on its pairing screen"))?.trim();
	if (!typed) return CANCELLED;
	const address = parseAddress(typed);
	if ("error" in address) return outcome("failed", address.error);
	const suggested = suggestedName(found?.name ?? address.host);
	const code = await ui.custom<string | undefined>((tui, theme, _keybindings, done) => new MaskedCodeInput(theme, done, () => tui.requestRender()), { blocked: { kind: "question", message: "Pairing code awaiting input" } });
	if (!code?.trim()) return CANCELLED;
	const link = await startIntercomLink({ agentHome: input.agentHome, name: suggested, host: address.host, port: address.port, code: code.trim(), holder: intercomMachineName() });
	if (link.status === "unverified") return outcome("unverified", `Pairing unverified: ${link.message}.`);
	if (link.status !== "confirming") return outcome("failed", `Pairing failed: ${link.message}.`);
	const offered = link.peerName ?? suggested;
	let name: string | undefined;
	for (let rule = ""; name === undefined; rule = NAME_RULE) {
		const named = await ui.input(`${rule}Name for ${typed} on this machine (Enter for ${offered})`, `Enter keeps ${offered}`);
		if (named === undefined) {
			await link.reject();
			return CANCELLED;
		}
		if (PLAIN_NAME.test(named.trim() || offered)) name = named.trim() || offered;
	}
	const answer = await ui.select(`Do these words match the screen of ${name}?${wordsBlock(link.words)}Choose No if they differ.`, [MATCH, DIFFER]);
	if (answer !== MATCH) {
		await link.reject();
		return REJECTED_HERE;
	}
	ui.notify(`Waiting for the owner of ${name} to confirm…`, "info");
	return linkEnded(await link.confirm(name), name);
}

/** How A's link ended once its owner confirmed. */
export function linkEnded(done: IntercomLinkOutcome, name: string): IntercomPairOutcome {
	if (done.status === "linked") return outcome("linked", `Linked to ${name}${done.replaced ? " (it replaced the earlier link of that name)" : ""}.`);
	if (done.status === "rejected") return REJECTED_THERE;
	if (done.status === "expired") return EXPIRED;
	return outcome("failed", `Pairing failed: ${done.message}.`);
}
