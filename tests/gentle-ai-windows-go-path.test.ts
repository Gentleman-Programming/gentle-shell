import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE,
	installGentleAi,
} from "../scripts/gentle-ai-installer.mjs";

test("Windows discovers local go.exe from PATH in order", { skip: process.platform !== "win32" }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "gentle-go-path-"));
	const cwd = process.cwd();
	const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH");
	const originalPath = process.env.PATH;
	t.after(async () => {
		delete process.env.PATH;
		if (pathKey !== undefined && originalPath !== undefined) process.env[pathKey] = originalPath;
		process.chdir(cwd);
		await rm(root, { recursive: true, force: true });
	});
	process.chdir(root);
	delete process.env.PATH;

	async function marker(name: string) {
		const directory = join(root, name);
		await mkdir(directory);
		await writeFile(join(directory, "go.exe"), "marker");
		return directory;
	}

	async function check(entries: string[], expected?: string) {
		process.env.Path = entries.join(";");
		const calls: [string, string[]][] = [];
		await assert.rejects(installGentleAi({
			packageRoot: root,
			temporaryDirectory: root,
			platform: "win32",
			arch: "x64",
			async execFile(file: string, args: string[]) {
				calls.push([file, args]);
				throw new Error("stop at Go version probe");
			},
		}), { name: "GentleAiInstallerError", code: GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE });
		assert.deepEqual(calls, expected ? [[join(expected, "go.exe"), ["version"]]] : [], entries.join(";"));
	}

	const accented = await marker("Développeur");
	const cjk = await marker("开发工具");
	const spaced = await marker("Go Tools");
	const semicolon = await marker("Go;Tools");
	const missing = join(root, "missing");
	const invalid = join(root, "invalid");
	await mkdir(join(invalid, "go.exe"), { recursive: true });

	await check([accented], accented);
	await check([cjk], cjk);
	await check([`  ${spaced}  `], spaced);
	await check([`"${semicolon}"`, spaced], semicolon);
	await check([missing, cjk], cjk);
	await check([join(accented, "go.exe"), spaced], spaced);
	await check([accented, cjk], accented);
	await check([cjk, accented], cjk);
	await check([invalid, spaced]);

	const relative = await marker("relative");
	await writeFile(join(root, "go.exe"), "cwd marker");
	await check(["", "  ", ".", "relative", missing]);
	await check(["", "relative", spaced], spaced);
	if (/^[A-Za-z]:/.test(root)) {
		await check([relative.slice(2), `${root.slice(0, 2)}relative`, spaced], spaced);
	}
});
