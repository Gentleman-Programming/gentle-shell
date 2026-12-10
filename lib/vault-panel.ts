// The human-only Engram vault panel behind /gentle:vault (and the Vault row of
// /gentle:customize). The model cannot call it: it is a command, not a tool.
//
// Locked: asks for the passphrase once with hidden input and starts the broker.
// Unlocked: lists every entry with its ON/OFF switch for the current session;
// choosing one grants or revokes it on the broker. "Lock vault" stops the
// broker, which turns every switch off for every session.
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { decodePrintableKey } from "./pi-tui-keys.ts";
import type { VaultEntry, VaultLauncher } from "./vault-broker.ts";
import { ensureVaultSession, lockVault, unlockVault, vaultBroker, vaultSessionNameFor, vaultSwitches } from "./vault-state.ts";

type PanelContext = Pick<ExtensionCommandContext | ExtensionContext, "ui" | "sessionManager" | "hasUI" | "mode">;
type Theme = { fg(color: string, text: string): string; bold?(text: string): string };

// Control characters (C0, DEL, C1) and the Unicode line and paragraph separators.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Stored text with every control character, line breaks included, shown as U+FFFD, so it cannot start a line of its own. */
export function visibleText(value: string): string {
	return value.replace(CONTROL_CHARACTERS, "\uFFFD");
}

/** Where an entry leads, never a secret: `user@host:port` for an SSH target. Control characters are shown as U+FFFD. */
export function vaultEntryDestination(entry: VaultEntry): string {
	return visibleText(rawDestination(entry));
}

function rawDestination(entry: VaultEntry): string {
	const metadata = entry.metadata ?? {};
	if (entry.kind === "ssh-target") {
		const host = metadata.host ?? "?";
		return `${metadata.user ? `${metadata.user}@` : ""}${host}:${metadata.port ?? 22}`;
	}
	if (entry.kind === "http-credential") return metadata.allowed_hosts?.join(", ") ?? "";
	if (entry.kind === "web-login") return metadata.allowed_origin ?? "";
	return "";
}

const PASTE_MARKERS = /\x1b\[20[01]~/g;

/**
 * Passphrase field that renders one bullet per character and never the text.
 * Enter submits, Esc or Ctrl+C cancels. The value is cleared when it is handed over.
 */
export class VaultPassphraseInput {
	#value = "";
	readonly #theme: Theme;
	readonly #requestRender: () => void;
	readonly #done: (value: string | undefined) => void;

	constructor(theme: Theme, requestRender: () => void, done: (value: string | undefined) => void) {
		this.#theme = theme;
		this.#requestRender = requestRender;
		this.#done = done;
	}

	render(width: number): string[] {
		const bullets = "•".repeat(Math.min(this.#value.length, Math.max(1, width - 16)));
		return [
			this.#theme.fg("accent", "Unlock the Engram vault"),
			`Passphrase: ${bullets}`,
			this.#theme.fg("muted", "Enter unlock · Esc cancel · the passphrase is never shown or stored"),
		];
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.enter)) {
			const value = this.#value;
			this.#value = "";
			this.#done(value);
			return;
		}
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
			this.#value = "";
			this.#done(undefined);
			return;
		}
		if (matchesKey(data, Key.backspace)) {
			this.#value = this.#value.slice(0, -1);
			this.#requestRender();
			return;
		}
		const printable = decodePrintableKey(data) ?? (data.startsWith("\x1b[200~") ? data.replace(PASTE_MARKERS, "").replace(/[\r\n]/g, "") : !/[\x00-\x1f\x7f]/.test(data) ? data : undefined);
		if (printable) {
			this.#value += printable;
			this.#requestRender();
		}
	}

	invalidate(): void {}
}

function askPassphrase(ctx: PanelContext): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => new VaultPassphraseInput(theme as Theme, () => tui.requestRender(), done), { overlay: true, overlayOptions: { anchor: "center", width: 64 } });
}

/**
 * Asks for the passphrase and unlocks. A separate function so the passphrase
 * lives only until it returns, not for as long as the panel stays open. Error
 * messages come from the broker client, which never includes the passphrase.
 */
async function unlockFromPanel(ctx: PanelContext, options: { launcher?: VaultLauncher }): Promise<boolean> {
	const passphrase = await askPassphrase(ctx);
	if (!passphrase) {
		ctx.ui.notify("The vault stays locked.", "info");
		return false;
	}
	try {
		await unlockVault(passphrase, options);
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : "Vault unlock failed.", "error");
		return false;
	}
	ctx.ui.notify("Vault unlocked. Every entry is OFF until you switch it on here.", "info");
	return true;
}

const LOCK = "Lock vault (turns every switch off for every session)";
const CLOSE = "Close";

export async function openVaultPanel(ctx: PanelContext, options: { launcher?: VaultLauncher } = {}): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		if (ctx.hasUI) ctx.ui.notify("The vault panel needs the terminal UI. Run /gentle:vault in an interactive Gentle Shell.", "warning");
		return;
	}
	if (!vaultBroker() && !(await unlockFromPanel(ctx, options))) return;
	try {
		while (true) {
			const broker = vaultBroker();
			if (!broker) return;
			const name = vaultSessionNameFor(ctx);
			const [entries, grants] = await Promise.all([broker.entries(), broker.grants()]);
			const { on, changed } = vaultSwitches(grants, name);
			const rows = entries.map((entry) => {
				const destination = vaultEntryDestination(entry);
				const note = changed.has(entry.name) ? " · destination changed: switch on again" : "";
				return { entry, on: on.has(entry.name), label: `${on.has(entry.name) ? "ON " : "OFF"}  ${entry.name} · ${entry.kind}${destination ? ` · ${destination}` : ""}${note}` };
			});
			const title = entries.length === 0
				? "Engram vault · no entries yet (add them in a terminal with `engram vault add`)"
				: "Engram vault · switches for this session (the agent never sees a credential)";
			const choice = await ctx.ui.select(title, [...rows.map((row) => row.label), LOCK, CLOSE]);
			if (choice === undefined || choice === CLOSE) return;
			if (choice === LOCK) {
				await lockVault();
				ctx.ui.notify("Vault locked. Every switch is off for every session.", "info");
				return;
			}
			const row = rows.find((item) => item.label === choice);
			if (!row) return;
			if (row.on) await broker.revoke(name, row.entry.name);
			else {
				await ensureVaultSession(ctx);
				await broker.grant(name, row.entry.name);
			}
		}
	} catch (error) {
		ctx.ui.notify(`Vault: ${error instanceof Error ? error.message : "request failed"}`, "error");
	}
}
