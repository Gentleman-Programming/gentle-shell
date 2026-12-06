#!/usr/bin/env node
// Offline, single-root Git preparation. A shared-object clone holds the source HEAD, index and current tracked
// bytes; Git materializes tracked files and ignored dependency directories are linked, never copied.
// Never runs probes or removes failed scratch.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statfsSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSensitiveRepositoryPath } from "../runtime/sensitive-paths.mjs";

const started = performance.now(), MAX_BYTES = 256 * 1024 * 1024, MAX_FILES = 20_000, MAX_MS = 300_000;
// Ignored directories with these names are dependency installs: linked into the scratch, never copied.
const DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "vendor"]);
// Manifests and lockfiles whose change means the shared installed dependencies may not match the baseline.
const DEPENDENCY_MANIFEST = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|composer\.(json|lock)|Gemfile(\.lock)?)$/;
const win32 = process.platform === "win32";
let plan, scratch, payloadBytes = 0;
const fail = reason => { throw new Error(reason); };
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const inside = (root, path) => { const rel = relative(root, path); return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`); };
const remaining = () => { const ms = MAX_MS - (performance.now() - started); if (ms <= 0) fail(`preparation deadline exceeded (${MAX_MS}ms)`); return Math.ceil(ms); };
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: win32 ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });
const git = (cwd, args, input, encoding = "utf8", maxBuffer = 64 * 1024 * 1024) => execFileSync("git", ["-c", "core.hooksPath=", "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", ...args], {
	cwd, env, input, encoding, timeout: remaining(), maxBuffer, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
});
const names = text => text.split("\0").filter(Boolean);
const statAt = path => { try { return lstatSync(path); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; } };
const toPosix = path => path.split(sep).join("/");

try {
	const [sourceArg, scratchArg, planArg, ...extra] = process.argv.slice(2);
	plan = JSON.parse(planArg);
	const lists = ["include", "runtimeArtifacts", "dependencies"];
	if (extra.length || !plan || !Array.isArray(plan.checks) || !plan.checks.length ||
		!plan.checks.every(command => typeof command === "string" && command.trim()) ||
		lists.some(key => plan[key] !== undefined && !Array.isArray(plan[key])) ||
		Object.keys(plan).some(key => !["checks", "baseline", ...lists].includes(key))) fail("expected source, fresh scratch, and {checks, include?, dependencies?, baseline?, runtimeArtifacts?} plan");
	const include = plan.include ?? [], explicitDependencies = plan.dependencies ?? [];
	const source = realpathSync(sourceArg);
	scratch = realpathSync(scratchArg);
	const scratchPath = scratchArg.replace(win32 ? /[\\/]+$/ : /\/+$/, "");
	const scratchStat = lstatSync(scratchPath);
	if (scratchStat.isSymbolicLink() || !scratchStat.isDirectory() || !inside(realpathSync(tmpdir()), scratch) || inside(source, scratch) || inside(scratch, source) || source === scratch || readdirSync(scratch).length) fail("scratch must be an empty real directory under system temp, outside source");
	const dotGit = lstatSync(join(source, ".git"));
	if (dotGit.isSymbolicLink() || !(dotGit.isDirectory() || dotGit.isFile()) ||
		realpathSync(git(source, ["rev-parse", "--show-toplevel"]).trim()) !== source) fail("unsupported repository: ordinary Git directory or registered linked worktree required");
	const gitDir = realpathSync(git(source, ["rev-parse", "--absolute-git-dir"]).trim());
	const commonDir = realpathSync(resolve(source, git(source, ["rev-parse", "--git-common-dir"]).trim()));
	// A linked worktree's .git file may name any directory; accept it only when the common directory
	// registered it for this exact checkout, so another checkout's index and HEAD are never borrowed.
	const ordinary = dotGit.isDirectory() && gitDir === join(source, ".git") && commonDir === gitDir;
	const registeredBack = path => { try { return realpathSync(resolve(gitDir, readFileSync(path, "utf8").trim())) === join(source, ".git"); } catch { return false; } };
	const linked = dotGit.isFile() && dirname(gitDir) === join(commonDir, "worktrees") && registeredBack(join(gitDir, "gitdir"));
	if (!ordinary && !linked) fail("unsupported repository: ordinary Git directory or registered linked worktree required");
	const head = git(source, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
	// Global and system config are disabled in env, so --list reads only repository and per-worktree config.
	const config = git(source, ["config", "--list"]);
	// Git also reads yes, on and 1 as true, and a later scope (config.worktree) overrides an earlier one:
	// read each matching key's effective value through --get instead of matching every listed spelling.
	const unsetAsEmpty = args => { try { return git(source, args); } catch (error) { if (error.status === 1) return ""; throw error; } };
	const enabled = pattern => [...new Set(unsetAsEmpty(["config", "--name-only", "--get-regexp", pattern]).split("\n").filter(Boolean))]
		.some(key => git(source, ["config", "--type=bool", "--get", key]).trim() === "true");
	if (existsSync(join(commonDir, "shallow")) || existsSync(join(commonDir, "objects", "info", "alternates")) ||
		/^extensions\.partialclone=/mi.test(config) || enabled("^core\\.sparsecheckout$") || enabled("^remote\\..*\\.promisor$") || git(source, ["for-each-ref", "--format=%(refname)", "refs/replace"]).trim()) fail("unsupported shallow, shared, sparse, partial or replaced Git history");
	if (plan.baseline !== undefined && (typeof plan.baseline !== "string" || !/^[a-f0-9]{40,64}$/.test(plan.baseline))) fail("baseline must be a full commit object ID");
	const indexPath = join(gitDir, "index"), indexHash = hash(readFileSync(indexPath));
	const staged = git(source, ["ls-files", "--stage", "-z"]);
	// Regular files and symlinks are materialized by Git; submodules and unmerged entries have no faithful scratch form.
	if (names(staged).some(entry => !/^(100644|100755|120000) [a-f0-9]+ 0\t/.test(entry))) fail("unsupported index: submodules or conflicts");
	if (names(git(source, ["ls-files", "-v", "-z"])).some(entry => !entry.startsWith("H "))) fail("unsupported index flags: sparse or assume-unchanged entries");
	const tracked = names(staged).map(entry => entry.slice(entry.indexOf("\t") + 1));
	// The tool guard's sensitive-path policy governs staging too. Naming a sensitive path is refused
	// before any clone; tracked sensitive files are skipped and reported, never blocked.
	const namedSensitive = [...include, ...explicitDependencies].filter(path => typeof path === "string" && isSensitiveRepositoryPath(path));
	if (namedSensitive.length) fail(`include names sensitive paths: ${JSON.stringify(namedSensitive)}. Remove them from include and re-run the preparer, or verify that check without the isolated preparer`);
	const files = new Map(), links = new Map(), removed = [], excludedRuntimeArtifacts = [], skippedSensitive = new Set(tracked.filter(isSensitiveRepositoryPath));
	function resolveInput(path) {
		remaining();
		if (typeof path !== "string" || !path || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git") || isAbsolute(path)) fail("unsupported input path: use literal repository-relative paths outside .git");
		const absolute = join(source, path);
		if (!inside(source, absolute)) fail("unsupported input outside repository");
		// Check each ancestor before following directories, including dependency junctions.
		for (let current = dirname(absolute); current !== source; current = dirname(current)) {
			if (statAt(current)?.isSymbolicLink()) fail("unsupported linked input; provide an independent regular-file dependency payload");
		}
		return absolute;
	}
	function addFile(path, absolute, stat) {
		if (files.has(path)) return;
		payloadBytes += stat.size;
		if (files.size >= MAX_FILES || payloadBytes > MAX_BYTES) fail("payload exceeds preparation limit (20000 files / 256MiB); narrow the complete required payload");
		files.set(path, { absolute, mode: stat.mode, digest: hash(readFileSync(absolute)) });
	}

	// Dependency directories: ignored directories with a known install name, plus the plan's explicit ones.
	const ignoredDirectories = names(git(source, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"]))
		.filter(path => path.endsWith("/")).map(path => path.slice(0, -1));
	for (const path of explicitDependencies) {
		const stat = statAt(resolveInput(path));
		if (!stat?.isDirectory() || stat.isSymbolicLink() || tracked.some(entry => entry === path || entry.startsWith(`${path}/`))) fail(`dependency must be an existing ignored directory without tracked files: ${path}`);
	}
	const candidates = [...new Set([...ignoredDirectories.filter(path => DEPENDENCY_DIRS.has(path.split("/").at(-1))), ...explicitDependencies])].sort();
	const dependencies = [];
	for (const path of candidates) {
		if (isSensitiveRepositoryPath(path)) skippedSensitive.add(path);
		else if (!dependencies.some(dependency => path.startsWith(`${dependency}/`))) dependencies.push(path);
	}
	const inDependency = path => dependencies.some(dependency => path === dependency || path.startsWith(`${dependency}/`));

	// Unstaged tracked changes: Git materializes the index; only the differing working bytes are copied.
	for (const path of names(git(source, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv"]))) {
		if (skippedSensitive.has(path)) continue;
		const absolute = resolveInput(path), stat = statAt(absolute);
		if (!stat) removed.push(path);
		else if (stat.isSymbolicLink()) links.set(path, readlinkSync(absolute));
		else if (stat.isFile()) addFile(path, absolute, stat);
		else fail("unsupported tracked file replaced by directory; no implicit untracked expansion");
	}
	function collect(path) {
		const absolute = resolveInput(path), stat = statAt(absolute);
		if (!stat) fail(`required input missing: ${path}`);
		if (inDependency(path)) return; // present through the dependency link
		if (stat.isSymbolicLink()) {
			let target;
			try { target = realpathSync(absolute); } catch { target = undefined; }
			if (!target || !(target === source || inside(source, target))) fail(`unsupported linked input outside the repository: ${path}; name dependency directories in dependencies`);
			links.set(path, readlinkSync(absolute));
			return;
		}
		if (stat.isDirectory()) {
			for (const entry of readdirSync(absolute).sort()) {
				if (isSensitiveRepositoryPath(`${path}/${entry}`)) skippedSensitive.add(`${path}/${entry}`);
				else collect(`${path}/${entry}`);
			}
			return;
		}
		if (!stat.isFile()) fail(`unsupported required runtime artifact: ${path}`);
		addFile(path, absolute, stat);
	}
	for (const path of include) collect(path);
	for (const path of plan.runtimeArtifacts ?? []) {
		const stat = statAt(resolveInput(path));
		if (!stat || stat.isFile() || stat.isDirectory()) fail(`runtime artifact must name an existing non-regular input: ${path}`);
		excludedRuntimeArtifacts.push(path);
	}
	const capacity = statfsSync(scratch);
	if (Number(capacity.bavail) * Number(capacity.bsize) < payloadBytes || (Number(capacity.ffree) > 0 && Number(capacity.ffree) < files.size)) fail("insufficient scratch capacity for required regular-file payload");

	// --shared reads the source objects through alternates; refs, config, index and stash stay independent.
	const clone = dir => git(scratch, ["clone", "--shared", "--no-checkout", "--template=", "--", source, dir]);
	// Writes never pass through a link the preparer created (a dependency link leads into the source).
	const target = (root, path) => {
		for (let current = dirname(join(root, path)); current !== root; current = dirname(current)) {
			if (statAt(current)?.isSymbolicLink()) fail(`unsupported input inside a linked dependency: ${path}`);
		}
		mkdirSync(dirname(join(root, path)), { recursive: true });
		return join(root, path);
	};
	const materialize = (dir, entries) => {
		// Without entries the index already holds the tree to materialize (the baseline's read-tree HEAD).
		if (entries !== undefined) { git(dir, ["read-tree", "--empty"]); if (entries) git(dir, ["update-index", "-z", "--index-info"], entries); }
		const paths = names(git(dir, ["ls-files", "-z"]));
		const hidden = paths.filter(isSensitiveRepositoryPath), shown = paths.filter(path => !isSensitiveRepositoryPath(path));
		for (const path of hidden) skippedSensitive.add(path);
		if (shown.length) git(dir, ["checkout-index", "-f", "-z", "--stdin"], shown.join("\0") + "\0");
		// Tracked sensitive paths stay in the index and HEAD (receipt contract) but are hidden from the scratch working tree.
		if (hidden.length) git(dir, ["update-index", "--skip-worktree", "-z", "--stdin"], hidden.join("\0") + "\0");
	};
	const link = (to, at) => {
		const directory = statAt(to) ? statSync(to).isDirectory() : false;
		try { symlinkSync(to, at, win32 ? (directory ? "junction" : "file") : undefined); }
		catch (error) { if (win32 && !directory && statAt(to)) copyFileSync(to, at); else throw error; }
	};
	// Each dependency directory becomes a real directory whose entries link to the source entries. A link that
	// leads back into the repository outside every dependency (a workspace package) is retargeted into the scratch tree.
	const mirror = root => {
		const walk = path => {
			mkdirSync(target(root, `${path}/.`), { recursive: true });
			for (const entry of readdirSync(join(source, path)).sort()) {
				remaining();
				const relativePath = `${path}/${entry}`, absolute = join(source, relativePath), stat = lstatSync(absolute);
				if (isSensitiveRepositoryPath(relativePath)) { skippedSensitive.add(relativePath); continue; }
				if (stat.isDirectory() && entry.startsWith("@")) { walk(relativePath); continue; }
				let to = absolute;
				if (stat.isSymbolicLink()) {
					try { to = realpathSync(absolute); } catch { continue; } // a dangling dependency link resolves nowhere
					const repositoryPath = toPosix(relative(source, to));
					if (inside(source, to) && !inDependency(repositoryPath)) to = join(root, repositoryPath);
				}
				link(to, join(root, relativePath));
			}
		};
		for (const dependency of dependencies) walk(dependency);
	};

	const work = join(scratch, "work");
	clone(work);
	if (git(work, ["rev-parse", "HEAD"]).trim() !== head) fail("source HEAD changed during preparation");
	if (plan.baseline) git(work, ["cat-file", "-e", `${plan.baseline}^{commit}`]);
	materialize(work, staged);
	for (const path of removed) if (statAt(join(work, path))) unlinkSync(join(work, path));
	for (const [path, to] of links) { const at = target(work, path); if (statAt(at)) unlinkSync(at); symlinkSync(to, at); }
	for (const [path, file] of files) {
		remaining();
		const bytes = readFileSync(file.absolute);
		if (hash(bytes) !== file.digest) fail("source input changed during preparation");
		const at = target(work, path);
		writeFileSync(at, bytes, { mode: file.mode });
		if (!win32) chmodSync(at, file.mode & 0o7777);
	}
	mirror(work);
	let baselineWork, dependencyManifestChanges;
	if (plan.baseline) {
		baselineWork = join(scratch, "baseline");
		clone(baselineWork);
		git(baselineWork, ["update-ref", "--no-deref", "HEAD", plan.baseline]);
		git(baselineWork, ["read-tree", "HEAD"]);
		materialize(baselineWork);
		mirror(baselineWork);
		// Both trees share the installed dependencies; name the manifests that differ so baseline results are read with that in mind.
		dependencyManifestChanges = names(git(work, ["diff", "--name-only", "-z", "--no-renames", plan.baseline, "--"])).filter(path => DEPENDENCY_MANIFEST.test(path)).sort();
	}
	if (git(work, ["ls-files", "--stage", "-z"]) !== staged || hash(readFileSync(indexPath)) !== indexHash || git(source, ["rev-parse", "HEAD"]).trim() !== head ||
		[...files.values()].some(file => hash(readFileSync(file.absolute)) !== file.digest) || removed.some(path => statAt(join(source, path))) ||
		[...links].some(([path, to]) => { const stat = statAt(join(source, path)); return !stat?.isSymbolicLink() || readlinkSync(join(source, path)) !== to; })) fail("source/index changed or copied index differs; no probes permitted");
	remaining();
	console.log(JSON.stringify({ status: "ready", work, ...(baselineWork ? { baselineWork } : {}), head, baseline: plan.baseline ?? head, fileCount: files.size + links.size, payloadBytes,
		linkedDependencies: dependencies, ...(dependencyManifestChanges ? { dependencyManifestChanges } : {}),
		durationMs: performance.now() - started, excludedRuntimeArtifacts, skippedSensitive: [...skippedSensitive].sort(), probesRun: 0 }));
} catch (error) {
	console.log(JSON.stringify({ status: "setup-failed", scratch, reason: error instanceof Error ? error.message : String(error),
		probesRun: 0, unrunChecks: Array.isArray(plan?.checks) ? plan.checks : [], payloadBytes, durationMs: performance.now() - started }));
	process.exitCode = 1;
}
