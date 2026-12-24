import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** Makes the packaged review contract read as missing or altered; every other file stays real. */
export function breakReviewContract(t: TestContext, how: "missing" | "altered"): void {
	const original = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (path: unknown, ...rest: unknown[]) => {
		if (!/[\\/]orchestration[\\/]pi\.md$/.test(String(path))) return Reflect.apply(original, fs, [path, ...rest]);
		if (how === "missing") throw Object.assign(new Error("ENOENT: fixture"), { code: "ENOENT" });
		return Buffer.from("altered contract");
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
