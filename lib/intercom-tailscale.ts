// What Tailscale tells pairing (#3664 W6 T2b; S2, D3): this machine's tailnet IPv4
// address, which B offers to serve on, and the online devices of this machine's own
// tailnet, which A picks B from. The list comes from `tailscale status --json`, run
// without a shell and with a short timeout; any failure means "no Tailscale" and the
// flows ask for an address as before. A node of another tailnet that is only allowed to
// connect here (`ShareeNode`, hidden by `tailscale status` itself) is never listed. A
// device listed here is only an address: the pair proof still decides whom A trusts.

import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";
import { INTERCOM_UNSAFE_TEXT } from "./intercom-local-ipc.ts";

export interface IntercomTailnetDevice {
	/** The device's host name, with control characters removed. */
	name: string;
	/** Its MagicDNS name, without the trailing dot. */
	dnsName?: string;
	ipv4: string;
}

export interface IntercomTailnet {
	/** This machine's tailnet IPv4 address. */
	self?: string;
	/** The online devices of this tailnet that have an IPv4 address, by name. */
	peers: IntercomTailnetDevice[];
}

/** How long `tailscale status --json` may take before pairing goes on without it. */
const TIMEOUT_MS = 3_000;
const OUTPUT_BYTES = 4 * 1024 * 1024;
const NAME_CHARS = 63;

type Node = { HostName?: unknown; DNSName?: unknown; TailscaleIPs?: unknown; Online?: unknown; ShareeNode?: unknown };

const record = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const ipv4Of = (node: Node) => (Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs.find((ip): ip is string => typeof ip === "string" && isIPv4(ip)) : undefined);
// Names come from other devices' owners: nothing that could drive the terminal, reorder or hide text is shown.
const UNSAFE = new RegExp(INTERCOM_UNSAFE_TEXT.source, "gu");
const shown = (value: unknown) => (typeof value === "string" ? value.replace(UNSAFE, "").slice(0, NAME_CHARS) : "");

/** The tailnet in `tailscale status --json` output; undefined unless Tailscale is running and logged in. */
export function parseTailscaleStatus(text: string): IntercomTailnet | undefined {
	let status: Record<string, unknown> | undefined;
	try {
		status = record(JSON.parse(text));
	} catch {
		return undefined;
	}
	const self = record(status?.Self) as Node | undefined;
	if (status?.BackendState !== "Running" || !self) return undefined;
	const peers: IntercomTailnetDevice[] = [];
	for (const value of Object.values(record(status.Peer) ?? {})) {
		const node = record(value) as Node | undefined;
		const ipv4 = node && ipv4Of(node);
		if (!node || !ipv4 || node.Online !== true || node.ShareeNode === true) continue;
		const dnsName = shown(node.DNSName).replace(/\.$/, "");
		const name = shown(node.HostName) || dnsName.split(".")[0] || ipv4;
		peers.push({ name, ...(dnsName ? { dnsName } : {}), ipv4 });
	}
	peers.sort((a, b) => a.name.localeCompare(b.name) || a.ipv4.localeCompare(b.ipv4));
	const ipv4 = ipv4Of(self);
	return { ...(ipv4 ? { self: ipv4 } : {}), peers };
}

/** Runs `tailscale status --json`; undefined when the binary is missing, fails, stalls or Tailscale is not up. */
export function readIntercomTailnet(options: { command?: string; timeoutMs?: number } = {}): Promise<IntercomTailnet | undefined> {
	return new Promise((resolve) => {
		execFile(options.command ?? "tailscale", ["status", "--json"], { timeout: options.timeoutMs ?? TIMEOUT_MS, maxBuffer: OUTPUT_BYTES, windowsHide: true, encoding: "utf8" },
			(error, stdout) => resolve(error ? undefined : parseTailscaleStatus(stdout)));
	});
}
