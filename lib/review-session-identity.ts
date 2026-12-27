import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitCommandOptions {
	encoding: "utf8";
	timeout: number;
	maxBuffer: number;
	windowsHide?: boolean;
}

export type GitAsyncRunner = (command: string, args: readonly string[], options: GitCommandOptions) => Promise<{ stdout: string }>;

export interface ReviewSessionIdentity {
	readonly sessionManager: { getSessionId(): unknown };
	readonly sessionId: string;
	readonly worktreeRoot: string;
	// A SHA-256 digest of the canonical Git common directory. It is stable for
	// sibling worktrees of one clone without serializing a filesystem path.
	readonly repositoryIdentity: string;
}

/** Resolves a non-secret, clone-stable identity from Git's canonical common dir. */
export async function resolveCanonicalGitRepositoryIdentity(
	cwd: string,
	run: GitAsyncRunner = execFileAsync as unknown as GitAsyncRunner,
): Promise<string | undefined> {
	try {
		const result = await run("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
			encoding: "utf8",
			timeout: 5_000,
			maxBuffer: 64 * 1024,
			windowsHide: true,
		});
		const output = result.stdout.trim();
		if (output.length === 0 || output.includes("\n") || output.includes("\r")) return undefined;
		return `sha256:${createHash("sha256").update(await realpath(resolve(cwd, output))).digest("hex")}`;
	} catch {
		return undefined;
	}
}

export function sameReviewSessionIdentity(left: ReviewSessionIdentity, right: ReviewSessionIdentity): boolean {
	return left.sessionManager === right.sessionManager && left.sessionId === right.sessionId && left.repositoryIdentity === right.repositoryIdentity;
}
