import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { __testing } from "../extensions/gentle-ai.ts";
import { allowedEditSurfaces, inheritAllowedEditSurfaces, isBoundedWriter, bindSessionRepositoryPreparation, boundSessionRepositoryAuthorityCurrent, captureBoundSessionRepositoryAuthority, isDevelopmentSurface, prepareBoundSessionRepository, safeBootstrapDirectory, sessionRepositoryAuthority, sourcePathWithinProject } from "../lib/bounded-writer-admission.ts";
import type { NativeReviewCli } from "../lib/native-review-cli.ts";

test("development admission excludes sensitive, config and bookkeeping surfaces structurally", () => {
	for (const path of ["README.md", "odd/tasks/feature.md", ".pi/settings.json", "docs/app.ts", ".ssh/app.ts", ".aws/app.ts", ".gnupg/app.ts", "credentials/app.ts", "tokens/app.ts", "secrets/app.ts", "vite.config.ts", ".env", "private.key"]) assert.equal(isDevelopmentSurface(path), false, path);
	for (const path of ["src/app.ts", "lib/core.go", "tests/feature.test.ts", "src/**/*"]) assert.equal(isDevelopmentSurface(path), true, path);
});

test("authority capture is synchronous and retains root/common-dir across misses", () => {
	let identity: { root: string; commonDir: string } | undefined = { root: "/fixture", commonDir: "/fixture/git" };
	const current = sessionRepositoryAuthority("/fixture", () => identity);
	identity = undefined;
	assert.equal(current(), false);
	identity = { root: "/fixture", commonDir: "/other/git" };
	assert.equal(current(), false);
	identity = { root: "/other", commonDir: "/fixture/git" };
	assert.equal(current(), false);
});

test("captured authority cannot fall back to missing or a replacement incarnation", () => {
	const cwd = realpathSync(tmpdir());
	const manager = { getSessionId: () => "same-id", getCwd: () => cwd };
	const neverBound = captureBoundSessionRepositoryAuthority(manager, cwd);
	assert.equal(neverBound(), true, "never-bound compatibility callers remain permitted");
	const unbind = bindSessionRepositoryPreparation(manager, cwd, async () => true, () => true);
	assert.equal(neverBound(), false, "capture cannot silently adopt a subsequently minted binding");
	const captured = captureBoundSessionRepositoryAuthority(manager, cwd);
	assert.equal(captured(), true);
	unbind();
	assert.equal(captured(), false, "revoked binding never becomes permissive absence");
	assert.equal(boundSessionRepositoryAuthorityCurrent(manager, cwd), false, "new calls from revoked owners are also rejected");
	const replacement = bindSessionRepositoryPreparation(manager, cwd, async () => true, () => true);
	assert.equal(captured(), false, "same manager and ID cannot substitute another incarnation");
	const fresh = captureBoundSessionRepositoryAuthority(manager, cwd);
	assert.equal(fresh(), true);
	manager.getSessionId = () => "changed-id";
	assert.equal(fresh(), false);
	replacement();
});

for (const race of ["loss", "replacement", "cancellation"] as const) {
	test(`pending preparation revalidates established authority and owner before STATUS: ${race}`, async t => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bootstrap-authority-race-")));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const manager = { getSessionId: () => "fixture", getCwd: () => cwd };
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		let calls = 0;
		const abort = new AbortController();
		const unbind = bindSessionRepositoryPreparation(manager, cwd, async (_root, current) => {
			execFileSync("git", ["init", "--quiet", cwd]);
			assert.equal(current(), true, "first authorized bootstrap establishes retained identity");
			await gate;
			if (!current()) return false;
			calls++;
			return true;
		}, () => true);
		const pending = prepareBoundSessionRepository(manager, cwd, abort.signal);
		let successor: (() => void) | undefined;
		if (race === "loss") renameSync(join(cwd, ".git"), join(cwd, "saved-git"));
		if (race === "replacement") successor = bindSessionRepositoryPreparation(manager, cwd, async () => true, () => true);
		if (race === "cancellation") abort.abort();
		release();
		assert.equal(await pending, false);
		assert.equal(calls, 0, "no STATUS after authority/owner/cancellation drift during await");
		unbind(); successor?.();
	});
}

// Never invoke native code against the real HOME or filesystem root.
test("explicit review protects canonical HOME aliases, filesystem root and sensitive directories", async t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bootstrap-safety-")));
	const home = join(root, "home");
	const alias = join(root, "home-alias");
	mkdirSync(home);
	mkdirSync(join(home, ".ssh"));
	symlinkSync(home, alias);
	const previousHome = process.env.HOME;
	const previousProfile = process.env.USERPROFILE;
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile;
		rmSync(root, { recursive: true, force: true });
	});
	// Node resolves the home from USERPROFILE on Windows and HOME on POSIX.
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	assert.equal(realpathSync(homedir()), home, "the protected home must be the isolated fixture");
	let calls = 0;
	const native = { reviewMode: async () => ({ operation: "status", status: { effective: "on", source: "global", global: "on", cloneLocal: "" } }), targetStatus: async () => { calls++; throw new Error("protected native invocation"); } } as unknown as NativeReviewCli;
	for (const target of [home, alias, "/", join(home, ".ssh")]) {
		try { await __testing.executeReviewControllerOperation({ operation: "inspect", workspaceRoot: target }, home, native, undefined, null); }
		catch { /* The public boundary can reject before returning an envelope. */ }
	}
	assert.equal(calls, 0, "no native STATUS against protected directories");
});

// A Git repository created in HOME, an ancestor of it, or a broad user folder
// turns every later Git call in the user's tree into a scan of everything
// below it (a Windows user measured ~47s startups). Bootstrap refuses them.
test("native bootstrap refuses HOME ancestors and broad user folders but keeps project folders", t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bootstrap-broad-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const broad = ["Documents", "Desktop", "Downloads", "OneDrive", "OneDrive - Contoso", join("OneDrive", "Documents")];
	for (const folder of [...broad, join("Documents", "project"), "project"]) mkdirSync(join(home, folder), { recursive: true });
	for (const target of [root, home, ...broad.map(folder => join(home, folder))]) assert.equal(safeBootstrapDirectory(target, { home }), undefined, target);
	for (const target of [join(home, "project"), join(home, "Documents", "project")]) assert.equal(safeBootstrapDirectory(target, { home }), target, target);
});

test("native bootstrap compares HOME case-insensitively on Windows only", t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bootstrap-case-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	mkdirSync(join(home, "project"), { recursive: true });
	const differentlyCasedHome = home.toUpperCase();
	assert.equal(safeBootstrapDirectory(home, { home: differentlyCasedHome, platform: "win32" }), undefined);
	assert.equal(safeBootstrapDirectory(home, { home: differentlyCasedHome, platform: "linux" }), home);
	assert.equal(safeBootstrapDirectory(join(home, "project"), { home: differentlyCasedHome, platform: "win32" }), join(home, "project"));
});

// gentle-shell#1713: a writer continuation without its own section was
// rejected, and every retry shortened the follow-up. A continuation resumes
// the same delegated task, so it inherits the surfaces that launch admitted.
test("writer continuations inherit the original surfaces only when they carry none", () => {
	const original = "Implement it.\n\n## Allowed edit surfaces\n- src/model.ts\n- `docs/with space.md`\n\n## Return\nReport";
	const inherited = inheritAllowedEditSurfaces("gentle-ai-worker", "Continue with the remaining specs.", undefined, original);
	assert.deepEqual(allowedEditSurfaces(inherited), ["docs/with space.md", "src/model.ts"]);
	assert.ok(inherited.startsWith("Continue with the remaining specs."));
	const own = "Continue.\n## Allowed edit surfaces\nsrc/other.ts";
	assert.equal(inheritAllowedEditSurfaces("gentle-ai-worker", own, undefined, original), own, "a follow-up section is validated as written, never merged");
	const viaContext = "## Allowed edit surfaces\nsrc/other.ts";
	assert.equal(inheritAllowedEditSurfaces("worker", "Continue.", viaContext, original), "Continue.");
	assert.equal(inheritAllowedEditSurfaces("gentle-ai-explore", "Continue.", undefined, original), "Continue.", "non-writers are untouched");
	assert.equal(inheritAllowedEditSurfaces("jd-fix-agent", "Continue.", undefined, original), "Continue.", "Judgment Day fix batches keep their exact protocol");
	assert.equal(inheritAllowedEditSurfaces("gentle-ai-worker", "Continue.", undefined, "No surfaces here."), "Continue.", "nothing to inherit stays rejectable");
	// Review R3-002: an entry admitted only when quoted must round-trip quoted.
	const quotedOnly = "## Allowed edit surfaces\n- `-`\n- src/model.ts";
	assert.deepEqual(allowedEditSurfaces(quotedOnly), ["-", "src/model.ts"]);
	assert.deepEqual(allowedEditSurfaces(inheritAllowedEditSurfaces("worker", "Continue.", undefined, quotedOnly)), ["-", "src/model.ts"]);
});

// gentle-shell#1731: only agents behind the surfaces guard claim surfaces at runtime.
test("bounded writers are exactly the agents behind the Allowed edit surfaces guard", () => {
	for (const name of ["gentle-ai-worker", "worker", "jd-fix-agent"]) assert.equal(isBoundedWriter(name), true, name);
	for (const name of ["explore", "gentle-ai-explore", "gentle-ai-verify", "reviewer", ""]) assert.equal(isBoundedWriter(name), false, name);
});

test("sourcePathWithinProject keeps a leading @ literal and preserves ordinary paths (#4130)", t => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "source-path-literal-at-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "@sample.ts"), "export const at = 1;\n");
	writeFileSync(join(cwd, "ordinary.ts"), "export const ordinary = 1;\n");
	assert.equal(sourcePathWithinProject("@sample.ts", cwd), cwd);
	assert.equal(sourcePathWithinProject("./@sample.ts", cwd), cwd);
	assert.equal(sourcePathWithinProject("sample.ts", cwd), undefined);
	assert.equal(sourcePathWithinProject("ordinary.ts", cwd), cwd);
});
