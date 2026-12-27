import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";

/** Canonical Tailscale CGNAT IPv4, without alternate numeric spellings. */
export function isTailnetIPv4(value: unknown): value is string {
	if (typeof value !== "string" || !/^100\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(value)) return false;
	const parts = value.split(".").map(Number);
	return parts[1] >= 64 && parts[1] <= 127 && parts[2] <= 255 && parts[3] <= 255;
}

export function tailnetIPv4(status: unknown): string | undefined {
	if (!status || typeof status !== "object") return undefined;
	const record = status as any;
	if (record.BackendState !== "Running" || record.Self?.Online !== true || !Array.isArray(record.Self.TailscaleIPs)) return undefined;
	return record.Self.TailscaleIPs.find(isTailnetIPv4);
}

export function designTailnetSnapshot(status: unknown, localAddresses: string[]): { address: string; peers: Set<string> } | undefined {
	const address = tailnetIPv4(status);
	if (!address || !localAddresses.includes(address)) return undefined;
	const peers = new Set<string>([address]);
	const peerRecords = (status as any).Peer;
	if (peerRecords && typeof peerRecords === "object") for (const peer of Object.values(peerRecords) as any[]) {
		if (Array.isArray(peer?.TailscaleIPs)) for (const ip of peer.TailscaleIPs) if (isTailnetIPv4(ip)) peers.add(ip);
	}
	return { address, peers };
}

/** Read only a fixed system binary, never a project executable or a PATH entry. */
export async function discoverDesignTailnet(): Promise<{ address: string; peers: Set<string> } | undefined> {
	for (const binary of process.platform === "win32" ? ["C:\\Program Files\\Tailscale\\tailscale.exe"] : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
		const output = await new Promise<string | undefined>((resolve) => {
			execFile(binary, ["status", "--json"], { timeout: 1500, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? undefined : stdout));
		});
		if (!output) continue;
		try {
			const addresses = Object.values(networkInterfaces()).flat().filter((entry) => entry?.family === "IPv4").map((entry) => entry!.address);
			return designTailnetSnapshot(JSON.parse(output), addresses);
		} catch { return undefined; }
	}
	return undefined;
}
