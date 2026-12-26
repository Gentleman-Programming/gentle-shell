// Gentle Desktop profile-apply bridge: reaches the `/gentle:profiles` owner in
// `extensions/gentle-ai.ts` through a versioned owner-service event/adapter,
// like the usage and design seams. The owner runs the screen's own "Use in this
// session" and "Make default" actions; this bridge only validates params and
// shapes owner results into the Desktop RPC contract. There is no second apply
// implementation and no file access here.

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ORCHESTRATOR_MODES, type OrchestratorMode } from "./agent-profiles.ts";
import type { DesktopRpcOutcome } from "./desktop-rpc.ts";
import { normalizeModelConfig } from "./model-routing-authority.ts";

/** `save_profile` is also the capability that says `apply_profile` accepts a `draft` (gentle-shell#3983). */
export const DESKTOP_PROFILES_METHODS = ["apply_profile", "save_profile"] as const;
export const DESKTOP_PROFILE_APPLIED_EVENT = "profile_applied";
export const DESKTOP_PROFILES_EVENTS = [DESKTOP_PROFILE_APPLIED_EVENT] as const;
export const DESKTOP_PROFILES_SERVICE_SCHEMA = "gentle-pi.desktop-profiles-service/v1";
export const DESKTOP_PROFILES_SERVICE_CHANNEL = "gentle:desktop:profiles-service";

const DISCOVERY_TIMEOUT_MS = 100;
const MAX_FIELD_LENGTH = 128;
const UNAVAILABLE = { code: "profiles_unavailable", message: "Profiles owner unavailable for this session" } as const;
const INVALID_PARAMS = { code: "invalid_request", message: "Invalid apply_profile parameters" } as const;
const INVALID_SAVE_PARAMS = { code: "invalid_request", message: "Invalid save_profile parameters" } as const;
const UNKNOWN_PROFILE = { code: "unknown_profile", message: "No saved profile with that name" } as const;
const BUSY = { code: "profile_apply_busy", message: "Another profile apply is in progress" } as const;

/** `default` is the screen's "Make default for new sessions"; `session` is "Use in this session". */
export type DesktopProfileApplyMode = "default" | "session";

/** A profile definition as the screen edits it: routing plus the two workflow options. */
export interface DesktopProfileDefinition {
	readonly config: Record<string, unknown>;
	readonly orchestratorMode?: OrchestratorMode;
	readonly controlledEngineering?: boolean;
}

export interface DesktopProfileApplyRequest {
	readonly profile: string;
	readonly mode: DesktopProfileApplyMode;
	readonly confirmation?: string;
	/** The screen's unsaved edits; `base` is the saved definition they were edited against, null for none. */
	readonly draft?: DesktopProfileDefinition;
	readonly base?: DesktopProfileDefinition | null;
	/** Make default with a draft: "Save and make default" or "Make the saved version default". */
	readonly save?: "draft" | "saved";
}

/** The screen's Save of one profile (#3739, #3851). */
export interface DesktopProfileSaveRequest {
	readonly profile: string;
	readonly draft: DesktopProfileDefinition;
	readonly base: DesktopProfileDefinition | null;
	readonly confirmation?: string;
}

export interface DesktopProfileNote {
	readonly level: "info" | "warning" | "error";
	readonly text: string;
}

export type DesktopProfileApplyResult =
	| { status: "confirmation_required"; title: string; message: string; confirmation: string }
	| { status: "applied" | "not_applied"; notes: DesktopProfileNote[] }
	| { status: "stale"; notes: DesktopProfileNote[] }
	| { status: "unknown_profile" }
	| { status: "busy" };

export type DesktopProfileSaveResult =
	/** `refresh` is the routing-refresh confirmation a save of the current default offers. */
	| { status: "saved"; notes: DesktopProfileNote[]; refresh?: { title: string; message: string; confirmation: string } }
	| { status: "stale" | "not_saved"; notes: DesktopProfileNote[] }
	| { status: "busy" };

export interface DesktopProfilesService {
	readonly schema: typeof DESKTOP_PROFILES_SERVICE_SCHEMA;
	apply(request: DesktopProfileApplyRequest): Promise<DesktopProfileApplyResult>;
	/** `/gentle:profiles clear` for this session; absent from an owner that predates it. */
	clear?(): Promise<{ status: "cleared" | "unchanged" | "not_cleared" | "busy" }>;
	/** Desktop `save_profile`; absent from an owner that predates it. */
	save?(request: DesktopProfileSaveRequest): Promise<DesktopProfileSaveResult>;
	dispose(): void;
}

// Process-wide: the apply owner (gentle-ai) and the Desktop config writer
// (gentle-desktop-rpc) may load this module separately, so the gate lives on a
// registered symbol rather than in module state.
const APPLY_GATE = Symbol.for("gentle-shell.desktop-profile-apply");
type GateHost = { [APPLY_GATE]?: boolean };

/**
 * Claims the single apply slot. While it is held, Desktop writes to the stores an
 * apply reads and rewrites (`profiles`, `profile_fallbacks`, `pins`) are refused,
 * so an apply's claim and rollback never overwrite an edit accepted mid-apply.
 */
export function beginDesktopProfileApply(): boolean {
	const host = globalThis as GateHost;
	if (host[APPLY_GATE]) return false;
	host[APPLY_GATE] = true;
	return true;
}

export function endDesktopProfileApply(): void {
	(globalThis as GateHost)[APPLY_GATE] = false;
}

export function isDesktopProfileApplyRunning(): boolean {
	return (globalThis as GateHost)[APPLY_GATE] === true;
}

/**
 * Binds a confirmation to the exact dialog the screen would show and to the
 * saved profile content the apply uses. Any change in the diff, the profile's
 * routes, its name or the mode yields a different token, so an apply never
 * proceeds on text the human did not see, even when the dialog lists no routes.
 */
export function desktopConfirmationToken(mode: DesktopProfileApplyMode, profile: string, title: string, message: string, config: unknown): string {
	return createHash("sha256").update(JSON.stringify([mode, profile, title, message, config])).digest("hex");
}

function isDesktopProfilesServiceShape(value: unknown): value is DesktopProfilesService {
	if (!value || typeof value !== "object") return false;
	const service = value as Partial<DesktopProfilesService>;
	return service.schema === DESKTOP_PROFILES_SERVICE_SCHEMA && typeof service.apply === "function" && typeof service.dispose === "function";
}

function boundedString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The routing must survive the owner's normalization unchanged: like `set_config`, a Desktop write is lossless. */
function parseDefinition(value: unknown): DesktopProfileDefinition | undefined {
	if (!isPlainObject(value) || !isPlainObject(value.config)) return undefined;
	// Through JSON, as the wire carries it: unset members and prototypes are not content.
	if (!isDeepStrictEqual(JSON.parse(JSON.stringify(normalizeModelConfig(value.config))), value.config)) return undefined;
	for (const key of Object.keys(value)) {
		if (key !== "config" && key !== "orchestratorMode" && key !== "controlledEngineering") return undefined;
	}
	const { orchestratorMode, controlledEngineering } = value;
	if (orchestratorMode !== undefined && !(ORCHESTRATOR_MODES as readonly unknown[]).includes(orchestratorMode)) return undefined;
	if (controlledEngineering !== undefined && typeof controlledEngineering !== "boolean") return undefined;
	return value as unknown as DesktopProfileDefinition;
}

/** A draft and its base travel together; `base` is null when the profile had no saved definition. */
function parseDraft(params: Record<string, unknown>): { draft: DesktopProfileDefinition; base: DesktopProfileDefinition | null } | undefined {
	const draft = parseDefinition(params.draft);
	const base = params.base === null ? null : parseDefinition(params.base);
	return draft && base !== undefined ? { draft, base } : undefined;
}

function parseApplyParams(params: Record<string, unknown>): DesktopProfileApplyRequest | undefined {
	for (const key of Object.keys(params)) {
		if (key !== "profile" && key !== "mode" && key !== "confirmation" && key !== "draft" && key !== "base" && key !== "save") return undefined;
	}
	const { profile, mode, confirmation } = params;
	if (!boundedString(profile)) return undefined;
	if (mode !== "default" && mode !== "session") return undefined;
	if (confirmation !== undefined && !boundedString(confirmation)) return undefined;
	const request: DesktopProfileApplyRequest = { profile, mode, ...(typeof confirmation === "string" ? { confirmation } : {}) };
	if (params.draft === undefined && params.base === undefined && params.save === undefined) return request;
	const edits = parseDraft(params);
	if (!edits) return undefined;
	// Make default with edits asks which version becomes the default; Use in this session never saves.
	if (mode === "session") return params.save === undefined ? { ...request, ...edits } : undefined;
	return params.save === "draft" || params.save === "saved" ? { ...request, ...edits, save: params.save } : undefined;
}

function parseSaveParams(params: Record<string, unknown>): DesktopProfileSaveRequest | undefined {
	for (const key of Object.keys(params)) {
		if (key !== "profile" && key !== "draft" && key !== "base" && key !== "confirmation") return undefined;
	}
	const { profile, confirmation } = params;
	if (!boundedString(profile)) return undefined;
	if (confirmation !== undefined && !boundedString(confirmation)) return undefined;
	const edits = parseDraft(params);
	if (!edits) return undefined;
	return { profile, ...edits, ...(typeof confirmation === "string" ? { confirmation } : {}) };
}

interface ProfilesServiceRequest { context: ExtensionContext; respond(service: DesktopProfilesService): void }

/** Discover the live profiles owner: a bounded, versioned request answered only by an adapter-shaped responder. */
export function discoverDesktopProfilesService(pi: ExtensionAPI, context: ExtensionContext): Promise<DesktopProfilesService | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => { settled = true; resolve(undefined); }, DISCOVERY_TIMEOUT_MS);
		const respond = (value: unknown) => {
			if (!isDesktopProfilesServiceShape(value)) return;
			if (settled) { value.dispose(); return; }
			settled = true; clearTimeout(timer); resolve(value);
		};
		try {
			pi.events.emit(DESKTOP_PROFILES_SERVICE_CHANNEL, { context, respond } satisfies ProfilesServiceRequest);
		} catch {
			settled = true; clearTimeout(timer); resolve(undefined);
		}
	});
}

/**
 * The Desktop domain slice for `apply_profile` and the `profile_applied` event.
 * The owner service is discovered per request with that request's command
 * context, because the apply binds to the session the request came from.
 */
export class DesktopProfilesBridge {
	private readonly pi: ExtensionAPI;
	private readonly discover: typeof discoverDesktopProfilesService;
	private host: ExtensionContext | undefined;

	constructor(pi: ExtensionAPI, discover: typeof discoverDesktopProfilesService = discoverDesktopProfilesService) {
		this.pi = pi;
		this.discover = discover;
	}

	attach(context: ExtensionContext): void {
		this.host = context;
	}

	reset(): void {
		this.host = undefined;
	}

	async handle(method: string, params: Record<string, unknown>): Promise<DesktopRpcOutcome | undefined> {
		if (method === "save_profile") return this.save(params);
		if (method !== "apply_profile") return undefined;
		const request = parseApplyParams(params);
		if (!request) return { ok: false, error: INVALID_PARAMS };
		const result = await this.withOwner((service) => service.apply(request));
		if (!result) return { ok: false, error: UNAVAILABLE };
		const subject = { profile: request.profile, mode: request.mode };
		switch (result.status) {
			case "confirmation_required":
				return {
					ok: true,
					data: { ...subject, status: result.status, confirmation: { title: result.title, message: result.message, token: result.confirmation } },
				};
			case "applied":
				return {
					ok: true,
					data: { ...subject, status: result.status, notes: result.notes },
					event: { name: DESKTOP_PROFILE_APPLIED_EVENT, data: { ...subject, source: "desktop" } },
				};
			case "not_applied":
			case "stale":
				return { ok: true, data: { ...subject, status: result.status, notes: result.notes } };
			case "unknown_profile":
				return { ok: false, error: UNKNOWN_PROFILE };
			case "busy":
				return { ok: false, error: BUSY };
			default:
				return { ok: false, error: UNAVAILABLE };
		}
	}

	private async save(params: Record<string, unknown>): Promise<DesktopRpcOutcome> {
		const request = parseSaveParams(params);
		if (!request) return { ok: false, error: INVALID_SAVE_PARAMS };
		const result = await this.withOwner((service) => service.save?.(request));
		if (!result) return { ok: false, error: UNAVAILABLE };
		const subject = { profile: request.profile };
		switch (result.status) {
			case "saved": {
				const { refresh } = result;
				const confirmation = refresh ? { confirmation: { title: refresh.title, message: refresh.message, token: refresh.confirmation } } : {};
				return { ok: true, data: { ...subject, status: result.status, notes: result.notes, ...confirmation } };
			}
			case "stale":
			case "not_saved":
				return { ok: true, data: { ...subject, status: result.status, notes: result.notes } };
			case "busy":
				return { ok: false, error: BUSY };
			default:
				return { ok: false, error: UNAVAILABLE };
		}
	}

	/** Runs one owner call for this request's session; undefined when there is no host, owner, or answer. */
	private async withOwner<T>(run: (service: DesktopProfilesService) => Promise<T> | undefined): Promise<T | undefined> {
		const context = this.host;
		if (!context) return undefined;
		let service: DesktopProfilesService | undefined;
		try {
			service = await this.discover(this.pi, context);
			if (!service) return undefined;
			return await run(service);
		} catch {
			return undefined;
		} finally {
			try {
				service?.dispose();
			} catch {
				/* owner teardown is best-effort */
			}
		}
	}
}
