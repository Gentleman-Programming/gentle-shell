// Gentle Desktop intercom slice (#3664 W6 T3; S3, S5): the desktop app pairs this
// machine with another through the pairing core the `/gentle:intercom pair|link`
// dialogs use. The bridge reaches the owner in `extensions/gentle-agents.ts`
// (`lib/intercom-desktop.ts`), which holds this session's one open pairing and one
// waiting link; nothing is stored here. `intercom_pair_start` answers the pairing
// code: this channel is the Desktop widget, which never reaches the model, a session
// entry or `get_messages`. No credential, fingerprint or file path crosses it.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DesktopRpcOutcome } from "./desktop-rpc.ts";

export const DESKTOP_INTERCOM_METHODS = ["intercom_status", "intercom_pair_start", "intercom_pair_status", "intercom_pair_decide", "intercom_link_start", "intercom_link_decide"] as const;
/** Every answer carries the state; the Desktop polls `intercom_pair_status`. */
export const DESKTOP_INTERCOM_EVENTS = [] as const;

export const DESKTOP_INTERCOM_SERVICE_SCHEMA = "gentle-pi.desktop-intercom-service/v1";
export const DESKTOP_INTERCOM_SERVICE_CHANNEL = "gentle:desktop:intercom-service";

export type DesktopIntercomMethod = typeof DESKTOP_INTERCOM_METHODS[number];
export type IntercomDecision = "confirm" | "reject";

export const INTERCOM_UNAVAILABLE = { code: "intercom_unavailable", message: "Intercom pairing is not available in this session" } as const;
export const INTERCOM_NOT_SERVING = { code: "intercom_not_serving", message: "Intercom is not serving on this machine; pass the address to serve on as host:port" } as const;
export const INTERCOM_PAIRING_BUSY = { code: "intercom_pairing_busy", message: "A pairing is already open in this session; finish or reject it first" } as const;
export const INTERCOM_PAIRING_NOT_FOUND = { code: "intercom_pairing_not_found", message: "No pairing with that id is open in this session" } as const;
export const INTERCOM_LINK_BUSY = { code: "intercom_link_busy", message: "A link is already waiting in this session; confirm or reject it first" } as const;
export const INTERCOM_LINK_NOT_FOUND = { code: "intercom_link_not_found", message: "No link with that id is waiting in this session" } as const;
export const invalidIntercomRequest = (method: string) => ({ code: "invalid_request", message: `Invalid ${method} parameters` });

/** The owner's answers, already in the wire shape. */
export interface DesktopIntercomService {
	readonly schema: typeof DESKTOP_INTERCOM_SERVICE_SCHEMA;
	status(): Promise<DesktopRpcOutcome>;
	pairStart(address: string | undefined): Promise<DesktopRpcOutcome>;
	pairStatus(pairingId: string): Promise<DesktopRpcOutcome>;
	pairDecide(pairingId: string, decision: IntercomDecision): Promise<DesktopRpcOutcome>;
	linkStart(input: { address: string; code: string; name?: string }): Promise<DesktopRpcOutcome>;
	linkDecide(linkId: string, decision: IntercomDecision): Promise<DesktopRpcOutcome>;
	dispose(): void;
}

function isServiceShape(value: unknown): value is DesktopIntercomService {
	if (!value || typeof value !== "object") return false;
	const service = value as Partial<DesktopIntercomService>;
	return service.schema === DESKTOP_INTERCOM_SERVICE_SCHEMA
		&& (["status", "pairStart", "pairStatus", "pairDecide", "linkStart", "linkDecide", "dispose"] as const).every((name) => typeof service[name] === "function");
}

type Params = Record<string, unknown>;
const onlyKeys = (params: Params, required: readonly string[], optional: readonly string[] = []) =>
	required.every((key) => key in params) && Object.keys(params).every((key) => required.includes(key) || optional.includes(key));
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const decision = (value: unknown): value is IntercomDecision => value === "confirm" || value === "reject";
/** `host:port` with a port; the owner checks the rest with the CLI's own rule. */
const address = (value: unknown): value is string => text(value, 262) && /:\d{1,5}$/.test(value);
const ID_CHARS = 64;

/** One request's validated call on the owner, or undefined when its params are invalid. */
function parseDesktopIntercomRequest(method: DesktopIntercomMethod, params: Params): ((service: DesktopIntercomService) => Promise<DesktopRpcOutcome>) | undefined {
	switch (method) {
		case "intercom_status":
			return onlyKeys(params, []) ? (service) => service.status() : undefined;
		case "intercom_pair_start":
			if (!onlyKeys(params, [], ["address"]) || ("address" in params && !address(params.address))) return undefined;
			return (service) => service.pairStart(params.address as string | undefined);
		case "intercom_pair_status":
			return onlyKeys(params, ["pairingId"]) && text(params.pairingId, ID_CHARS) ? (service) => service.pairStatus(params.pairingId as string) : undefined;
		case "intercom_pair_decide":
			return onlyKeys(params, ["pairingId", "decision"]) && text(params.pairingId, ID_CHARS) && decision(params.decision)
				? (service) => service.pairDecide(params.pairingId as string, params.decision as IntercomDecision) : undefined;
		case "intercom_link_start":
			if (!onlyKeys(params, ["address", "code"], ["name"]) || !address(params.address) || !text(params.code, 32) || ("name" in params && !text(params.name, 32))) return undefined;
			return (service) => service.linkStart({ address: params.address as string, code: params.code as string, ...("name" in params ? { name: params.name as string } : {}) });
		case "intercom_link_decide":
			return onlyKeys(params, ["linkId", "decision"]) && text(params.linkId, ID_CHARS) && decision(params.decision)
				? (service) => service.linkDecide(params.linkId as string, params.decision as IntercomDecision) : undefined;
	}
}

const DISCOVERY_TIMEOUT_MS = 100;

interface ServiceRequest { context: ExtensionContext; respond(service: DesktopIntercomService): void }

/** Discover the live intercom owner: a bounded, versioned request answered only by an adapter-shaped responder. */
export function discoverDesktopIntercomService(pi: ExtensionAPI, context: ExtensionContext): Promise<DesktopIntercomService | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => { settled = true; resolve(undefined); }, DISCOVERY_TIMEOUT_MS);
		const respond = (value: unknown) => {
			if (!isServiceShape(value)) return;
			if (settled) { value.dispose(); return; }
			settled = true; clearTimeout(timer); resolve(value);
		};
		try {
			pi.events.emit(DESKTOP_INTERCOM_SERVICE_CHANNEL, { context, respond } satisfies ServiceRequest);
		} catch {
			settled = true; clearTimeout(timer); resolve(undefined);
		}
	});
}

const isMethod = (method: string): method is DesktopIntercomMethod => (DESKTOP_INTERCOM_METHODS as readonly string[]).includes(method);
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** An owner answer passes only in the outcome shape; anything else is unavailable. */
const checked = (value: unknown): DesktopRpcOutcome => {
	if (record(value) && value.ok === true && record(value.data)) return { ok: true, data: value.data };
	if (record(value) && value.ok === false && record(value.error) && typeof value.error.code === "string" && typeof value.error.message === "string") {
		return { ok: false, error: { code: value.error.code, message: value.error.message } };
	}
	return { ok: false, error: INTERCOM_UNAVAILABLE };
};

/** The Desktop domain slice for the intercom methods. A reset drops the bound context. */
export class DesktopIntercomBridge {
	private readonly pi: ExtensionAPI;
	private host: ExtensionContext | undefined;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	attach(context: ExtensionContext): void {
		this.host = context;
	}

	reset(): void {
		this.host = undefined;
	}

	async handle(method: string, params: Params): Promise<DesktopRpcOutcome | undefined> {
		if (!isMethod(method)) return undefined;
		// Parse before discovery: a malformed request never reaches the owner.
		const run = parseDesktopIntercomRequest(method, params);
		if (!run) return { ok: false, error: invalidIntercomRequest(method) };
		const context = this.host;
		if (!context) return { ok: false, error: INTERCOM_UNAVAILABLE };
		let service: DesktopIntercomService | undefined;
		try {
			service = await discoverDesktopIntercomService(this.pi, context);
			return service ? checked(await run(service)) : { ok: false, error: INTERCOM_UNAVAILABLE };
		} catch {
			// Owner failures can name files; none crosses.
			return { ok: false, error: INTERCOM_UNAVAILABLE };
		} finally {
			try { service?.dispose(); } catch { /* owner teardown is best-effort */ }
		}
	}
}
