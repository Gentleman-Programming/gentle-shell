import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** Contracts the lock verifies but whose layout is not the expected one. */
const UNEXPECTED_LAYOUTS = {
	"without a title": "Preamble.\n\n## Entry rule\n\nWhen.\n\n## Lens selection\n",
	"with another first section": "# Contract\n\n## Lens selection\n\nDetail.\n\n## Entry rule\n\nWhen.\n",
	"with an empty entry rule": "# Contract\n\n## Entry rule\n\n## Lens selection\n",
	"with nothing after the entry rule": "# Contract\n\n## Entry rule\n\nWhen.\n",
	"with CRLF line endings": "# Contract\r\n\r\n## Entry rule\r\n\r\nWhen.\r\n\r\n## Lens selection\r\n",
} as const;
type Breakage = "missing" | "altered" | keyof typeof UNEXPECTED_LAYOUTS;
export const REVIEW_CONTRACT_BREAKAGES = ["missing", "altered", ...Object.keys(UNEXPECTED_LAYOUTS)] as Breakage[];

/** Makes the packaged review contract read as broken; every other file stays real. */
export function breakReviewContract(t: TestContext, how: Breakage): void {
	const original = fs.readFileSync;
	const layout = how === "missing" || how === "altered" ? undefined : Buffer.from(UNEXPECTED_LAYOUTS[how]);
	t.mock.method(fs, "readFileSync", (path: unknown, ...rest: unknown[]) => {
		const read = () => Reflect.apply(original, fs, [path, ...rest]);
		if (layout !== undefined && /[\\/]provider-contract\.lock\.json$/.test(String(path))) {
			const lock = JSON.parse(String(read()));
			lock.entries["orchestration/pi.md"] = createHash("sha256").update(layout).digest("hex");
			return JSON.stringify(lock);
		}
		if (!/[\\/]orchestration[\\/]pi\.md$/.test(String(path))) return read();
		if (how === "missing") throw Object.assign(new Error("ENOENT: fixture"), { code: "ENOENT" });
		return layout ?? Buffer.from("altered contract");
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
