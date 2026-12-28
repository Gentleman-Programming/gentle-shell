// The Engram vault's door for the standalone desktop app (gentle-shell-gpui),
// over the desktop RPC channel only (docs/desktop-rpc.md, "Vault limits").
//
// Every operation delegates to the owner the terminal panel uses
// (lib/vault-panel.ts, lib/vault-state.ts): the same state reader, the same
// unlock, the same switch and the same lock. There is no second store and no
// second unlock path. The passphrase never travels as a parameter: the session
// asks for it through its own UI input request, which the app answers on Pi's
// reply channel, and it goes from there straight to the broker's stdin.
//
// Not reachable by the agent: no tool, nothing on pi.events, nothing in the
// Herdr desktop feed (lib/desktop-feed-actions.ts has no vault action). The
// two escalating calls (unlock, switch on) are also refused while the session
// is busy, in case some path to the command was missed.
import { randomBytes } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DESKTOP_VAULT_PASSPHRASE_MARKER, type DesktopRpcOutcome } from "./desktop-rpc.ts";
import { readVaultState, type VaultState } from "./vault-panel.ts";
import type { VaultLauncher } from "./vault-broker.ts";
import { existingVaultDirectory, lockVault, observeVaultChanges, setVaultSwitch, unlockVault, vaultBroker, vaultOwner } from "./vault-state.ts";

export const DESKTOP_VAULT_METHODS = ["get_vault_state", "unlock_vault", "set_vault_grant", "lock_vault"] as const;
export const DESKTOP_VAULT_EVENT = "vault_state_changed";
/** Published, with a fresh nonce, right before each passphrase input request. */
export const DESKTOP_VAULT_PASSPHRASE_EVENT = "vault_passphrase_requested";
export const DESKTOP_VAULT_EVENTS = [DESKTOP_VAULT_EVENT, DESKTOP_VAULT_PASSPHRASE_EVENT] as const;
/**
 * The title prefix of the session's input request for the passphrase; the
 * full title is `<prefix>:<nonce>`, the nonce being the one just published in
 * `vault_passphrase_requested` on this channel. The app shows a masked field
 * only for that title, so a tool that copies the prefix into a dialog title
 * (model-supplied text) never gets one: the model never sees a nonce.
 */
export const VAULT_PASSPHRASE_INPUT_TITLE = `${DESKTOP_VAULT_PASSPHRASE_MARKER}/v1`;
export const VAULT_PASSPHRASE_INPUT_PLACEHOLDER = "Engram vault passphrase";

type VaultError = { code: string; message: string };

const INVALID_PARAMS = { code: "invalid_request", message: "Invalid vault parameters" } as const;
export const DESKTOP_VAULT_ERRORS = {
	missing: { code: "vault_missing", message: "There is no Engram vault. Create one in a terminal with `engram vault init`." },
	alreadyUnlocked: { code: "vault_already_unlocked", message: "The vault is already unlocked." },
	cancelled: { code: "vault_cancelled", message: "No passphrase was given; the vault stays locked." },
	wrongPassphrase: { code: "vault_wrong_passphrase", message: "Wrong passphrase; the vault stays locked." },
	unavailable: { code: "vault_unavailable", message: "The vault broker is unavailable." },
	locked: { code: "vault_locked", message: "The vault is locked." },
	entryUnknown: { code: "vault_entry_unknown", message: "The vault has no entry with that name." },
	busy: { code: "vault_busy_refused", message: "Unlocking the vault and switching an entry on are refused while the agent, a background job or a subagent is running, or within 2 s after; try again when the session is idle." },
} as const satisfies Record<string, VaultError>;
const E = DESKTOP_VAULT_ERRORS;

export type DesktopVaultEmit = (event: string, data: Record<string, unknown>) => void;

function fail(error: VaultError): DesktopRpcOutcome {
	return { ok: false, error: { ...error } };
}

function parseGrant(params: Record<string, unknown>): { entry: string; on: boolean } | undefined {
	if (Object.keys(params).some((key) => key !== "entry" && key !== "on")) return undefined;
	if (typeof params.entry !== "string" || typeof params.on !== "boolean") return undefined;
	return { entry: params.entry, on: params.on };
}

/** The broker client's unlock errors never include the passphrase or the child's output; only their kind is passed on. */
function unlockError(error: unknown): VaultError {
	const message = error instanceof Error ? error.message : "";
	if (message === "Vault unlock failed: wrong passphrase") return E.wrongPassphrase;
	if (message.startsWith("Vault unlock failed: no vault found")) return E.missing;
	return E.unavailable;
}

/**
 * Asks the app for the passphrase and unlocks. A separate function so the
 * passphrase lives only until it returns, as in the terminal panel. A fresh
 * nonce goes to the app on its own channel first (never to the model, a
 * session entry or pi.events); the input title carries it, and it is
 * forgotten when the input returns.
 */
async function unlockFromInput(context: ExtensionContext, launcher: VaultLauncher, emit: DesktopVaultEmit, busy: () => Promise<boolean>): Promise<VaultError | undefined> {
	let passphrase: string | undefined;
	try {
		const nonce = randomBytes(16).toString("hex");
		emit(DESKTOP_VAULT_PASSPHRASE_EVENT, { nonce });
		passphrase = await context.ui.input(`${VAULT_PASSPHRASE_INPUT_TITLE}:${nonce}`, VAULT_PASSPHRASE_INPUT_PLACEHOLDER);
	} catch {
		return E.unavailable;
	}
	if (!passphrase) return E.cancelled;
	// The agent may have started while the user typed: the passphrase is dropped.
	if (await busy()) return E.busy;
	// Unlocked from the terminal while the app asked.
	if (vaultBroker()) return E.alreadyUnlocked;
	try {
		await unlockVault(passphrase, { launcher });
		return undefined;
	} catch (error) {
		return unlockError(error);
	}
}

/**
 * Desktop RPC bridge over the vault owner. Once wired for an interactive RPC
 * host it follows the owner's change observer, so a change made through the
 * terminal panel or a broker that exits becomes a `vault_state_changed` event;
 * a change this channel made is answered with its own event once, never echoed.
 */
export class DesktopVaultBridge {
	private readonly busy: () => Promise<boolean>;
	private host: ExtensionContext | undefined;
	private emit: DesktopVaultEmit | undefined;
	private unobserve: (() => void) | undefined;
	private generation = 0;
	/** The last state this channel reported (response or event), as JSON. */
	private reported: string | undefined;
	private inFlight = 0;
	private deferred = false;
	private refreshes = 0;

	/** `busy`: whether the agent, a job or a subagent of this session runs now or did within the quiet window. */
	constructor(busy: () => Promise<boolean>) {
		this.busy = busy;
	}

	attach(context: ExtensionContext): void {
		this.host = context;
	}

	reset(): void {
		this.generation += 1;
		const unobserve = this.unobserve;
		this.host = undefined;
		this.emit = undefined;
		this.unobserve = undefined;
		this.reported = undefined;
		this.inFlight = 0;
		this.deferred = false;
		unobserve?.();
	}

	/** Interactive RPC hosts only, after `attach`. */
	wire(emit: DesktopVaultEmit): void {
		if (!this.host || this.unobserve) return;
		this.emit = emit;
		this.unobserve = observeVaultChanges(() => void this.refresh());
	}

	async handle(method: string, params: Record<string, unknown>): Promise<DesktopRpcOutcome | undefined> {
		if (!(DESKTOP_VAULT_METHODS as readonly string[]).includes(method)) return undefined;
		const context = this.host;
		const owner = vaultOwner();
		if (!context || !owner) return fail(E.unavailable);
		switch (method) {
			case "get_vault_state": {
				if (Object.keys(params).length > 0) return fail(INVALID_PARAMS);
				const state = await this.read(context);
				if (!state) return fail(E.unavailable);
				this.reported = JSON.stringify(state);
				return { ok: true, data: { ...state } };
			}
			case "unlock_vault": {
				// No parameter at all, a passphrase least of all: the request travels as a prompt line.
				if (Object.keys(params).length > 0) return fail(INVALID_PARAMS);
				if (vaultBroker()) return fail(E.alreadyUnlocked);
				if (existingVaultDirectory(owner.env) === undefined) return fail(E.missing);
				if (await this.busy()) return fail(E.busy);
				const emit = this.emit;
				if (!emit) return fail(E.unavailable);
				return this.change(context, () => unlockFromInput(context, owner.launcher, emit, this.busy));
			}
			case "set_vault_grant": {
				const parsed = parseGrant(params);
				if (!parsed) return fail(INVALID_PARAMS);
				if (parsed.on && (await this.busy())) return fail(E.busy);
				if (!vaultBroker()) return fail(E.locked);
				return this.change(context, async () => {
					const broker = vaultBroker();
					if (!broker) return E.locked;
					try {
						if (!(await broker.entries()).some((entry) => entry.name === parsed.entry)) return E.entryUnknown;
						// Checked again right before the grant: the agent may have started meanwhile.
						if (parsed.on && (await this.busy())) return E.busy;
						await setVaultSwitch(context, parsed.entry, parsed.on);
						return undefined;
					} catch {
						return E.unavailable;
					}
				});
			}
			default: {
				if (Object.keys(params).length > 0) return fail(INVALID_PARAMS);
				return this.change(context, async () => {
					try {
						await lockVault();
						return undefined;
					} catch {
						return E.unavailable;
					}
				});
			}
		}
	}

	private async read(context: ExtensionContext): Promise<VaultState | undefined> {
		try {
			return await readVaultState(context, vaultOwner()?.env ?? process.env);
		} catch {
			return undefined;
		}
	}

	/** Runs one change; the answer carries the new state and, when it differs from before, its event. */
	private async change(context: ExtensionContext, apply: () => Promise<VaultError | undefined>): Promise<DesktopRpcOutcome> {
		const generation = this.generation;
		this.inFlight += 1;
		try {
			const before = await this.read(context);
			const failure = await apply();
			if (failure) return fail(failure);
			const after = await this.read(context);
			if (!after) return fail(E.unavailable);
			const json = JSON.stringify(after);
			if (generation === this.generation) this.reported = json;
			if (before && JSON.stringify(before) === json) return { ok: true, data: { ...after } };
			return { ok: true, data: { ...after }, event: { name: DESKTOP_VAULT_EVENT, data: { ...after } } };
		} finally {
			if (generation === this.generation) {
				this.inFlight -= 1;
				if (this.inFlight === 0 && this.deferred) {
					this.deferred = false;
					void this.refresh();
				}
			}
		}
	}

	/** An owner notification: emit the state when it is not the one this channel last reported. */
	private async refresh(): Promise<void> {
		const context = this.host;
		const emit = this.emit;
		if (!context || !emit) return;
		if (this.inFlight > 0) {
			this.deferred = true;
			return;
		}
		const generation = this.generation;
		const sequence = ++this.refreshes;
		const state = await this.read(context);
		// Only the newest read reports; a change in flight reports for itself.
		if (generation !== this.generation || sequence !== this.refreshes || !state) return;
		if (this.inFlight > 0) {
			this.deferred = true;
			return;
		}
		const json = JSON.stringify(state);
		if (json === this.reported) return;
		this.reported = json;
		try {
			emit(DESKTOP_VAULT_EVENT, { ...state });
		} catch {
			/* a closed transport never throws back into the owner */
		}
	}
}
