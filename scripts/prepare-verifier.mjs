#!/usr/bin/env node
// Offline, single-root Git preparation. A shared-object clone holds the source HEAD, index and current tracked
// bytes; Git materializes tracked files and ignored dependency directories are linked, never copied.
// Never runs probes or removes failed scratch.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync as realpathJs, statfsSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSensitiveRepositoryPath } from "../runtime/sensitive-paths.mjs";

const started = performance.now(), MAX_BYTES = 256 * 1024 * 1024, MAX_FILES = 20_000, MAX_MS = 300_000;
// Ignored directories with these names are dependency installs: linked into the scratch, never copied.
const DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "vendor"]);
// Manifests and lockfiles whose change means the shared installed dependencies may not match the baseline.
const DEPENDENCY_MANIFEST = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|composer\.(json|lock)|Gemfile(\.lock)?)$/;
// Inside a Python virtual environment (a dependency directory holding pyvenv.cfg) these directories are mirrored
// as real directories: the interpreter directory, so Python finds the scratch pyvenv.cfg next to its unresolved
// path, and site-packages, where editable installs name the source tree by absolute path.
const VENV_MIRRORED = /^(bin|Scripts|lib|Lib|lib\/python3[^/]*|(lib\/python3[^/]*|Lib)\/site-packages(\/__pycache__)?)$/;
const SITE_PACKAGES = /^(lib\/python3[^/]*|Lib)\/site-packages$/;
// A plain single- or double-quoted Python string literal (no prefix such as r or f).
const PY_STRING = /(?<!\w)(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const win32 = process.platform === "win32";
// Native realpath expands Windows 8.3 short names (C:\\Users\\RUNNER~1) the way Git reports paths; the JS one keeps them.
const realpathSync = path => realpathJs.native(path);
let plan, scratch, payloadBytes = 0;
const fail = reason => { throw new Error(reason); };
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const inside = (root, path) => { const rel = relative(root, path); return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`); };
const remaining = () => { const ms = MAX_MS - (performance.now() - started); if (ms <= 0) fail(`preparation deadline exceeded (${MAX_MS}ms)`); return Math.ceil(ms); };
// S22: a source another user owns (an SMB share) needs the safe.directory entries the user already trusts. Read them
// with the caller's own environment outside any repository and keep only protected scopes (never local/worktree);
// unset (exit 1) or any failure forwards none. Nothing else is read from global or system config.
const trustedDirectories = () => {
	try {
		return execFileSync("git", ["config", "--show-scope", "--get-all", "safe.directory"], { cwd: realpathSync(tmpdir()), encoding: "utf8", timeout: remaining(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
			.split("\n").flatMap(line => { const [scope, ...value] = line.split("\t"); return ["system", "global", "command"].includes(scope) ? [value.join("\t")] : []; });
	} catch { return []; }
};
const trusted = trustedDirectories();
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
// Git for Windows rejects NUL as GIT_CONFIG_GLOBAL (#3435) and maps /dev/null like every other platform.
Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });
// Command-scope config reaches every Git command the preparer runs, and their children, verbatim (Git does the matching).
Object.assign(env, { GIT_CONFIG_COUNT: String(trusted.length) }, ...trusted.map((value, i) => ({ [`GIT_CONFIG_KEY_${i}`]: "safe.directory", [`GIT_CONFIG_VALUE_${i}`]: value })));
const git = (cwd, args, input) => execFileSync("git", ["-c", "core.hooksPath=", "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", ...args], {
	cwd, env, input, encoding: "utf8", timeout: remaining(), maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
});
const names = text => text.split("\0").filter(Boolean);
const statAt = path => { try { return lstatSync(path); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; } };
const under = (dirs, path) => dirs.some(dir => path === dir || path.startsWith(`${dir}/`));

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
	// BSD mktemp on macOS ignores TMPDIR and uses the per-user temp directory (#3385).
	const darwinTemp = () => { try { return [execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 5000 }).trim()].filter(Boolean); } catch { return []; } };
	const tempRoots = [tmpdir(), ...(win32 ? [] : ["/tmp", "/var/tmp"]), ...(process.platform === "darwin" ? darwinTemp() : [])].flatMap(root => { try { return [realpathSync(root)]; } catch { return []; } });
	if (scratchStat.isSymbolicLink() || !scratchStat.isDirectory() || !tempRoots.some(root => inside(root, scratch)) || inside(source, scratch) || inside(scratch, source) || source === scratch || readdirSync(scratch).length) fail("scratch must be an empty real directory under system temp, outside source");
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
	// Global and system config are disabled in env, so --list reads only repository and per-worktree config
	// (plus the forwarded command-scope safe.directory entries).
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
	const staged = git(source, ["ls-files", "--stage", "-z"]), stagedEntries = names(staged);
	// Regular files and symlinks are materialized by Git and gitlinks become submodule clones; unmerged entries have no faithful scratch form.
	if (stagedEntries.some(entry => !/^(100644|100755|120000|160000) [a-f0-9]+ 0\t/.test(entry))) fail("unsupported index: conflicts");
	if (names(git(source, ["ls-files", "-v", "-z"])).some(entry => !entry.startsWith("H "))) fail("unsupported index flags: sparse or assume-unchanged entries");
	const tracked = stagedEntries.map(entry => entry.slice(entry.indexOf("\t") + 1));
	const gitlinks = new Set(stagedEntries.filter(entry => entry.startsWith("160000 ")).map(entry => entry.slice(entry.indexOf("\t") + 1)));
	// The tool guard's sensitive-path policy governs staging too. Naming a sensitive path is refused
	// before any clone; tracked sensitive files are skipped and reported, never blocked.
	const namedSensitive = [...include, ...explicitDependencies].filter(path => typeof path === "string" && isSensitiveRepositoryPath(path));
	if (namedSensitive.length) fail(`include names sensitive paths: ${JSON.stringify(namedSensitive)}. Remove them from include and re-run the preparer, or verify that check without the isolated preparer`);
	const files = new Map(), links = new Map(), removed = [], excludedRuntimeArtifacts = [], skippedSensitive = new Set(tracked.filter(isSensitiveRepositoryPath));
	function resolveInput(path) {
		remaining();
		if (typeof path !== "string" || !path || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git") || isAbsolute(path)) fail("unsupported input path: use literal repository-relative paths outside .git");
		const absolute = join(source, path);
		if (!inside(source, absolute)) fail("unsupported input outside repository"); // trust boundary, kept even though the path checks above make it unreachable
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
	// `prefix` names a submodule's path in the superproject, so reported paths stay superproject-relative.
	// A discovered candidate that is itself a link is never a dependency directory and is never followed. On POSIX Git
	// does not list a symlink as an ignored directory (`node_modules/` matches only real directories), but on Windows it
	// lists a directory junction as one, so the lstat filter here is what keeps a junction out on both platforms.
	// Explicit dependencies are not filtered: they were already validated (a linked one fails loudly) before this runs.
	const dependencyDirectories = (repository, prefix, explicit = []) => {
		const ignored = names(git(repository, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"]))
			.filter(path => path.endsWith("/")).map(path => path.slice(0, -1))
			.filter(path => DEPENDENCY_DIRS.has(path.split("/").at(-1)) && !statAt(join(repository, path))?.isSymbolicLink());
		const found = [];
		for (const path of [...new Set([...ignored, ...explicit])].sort()) {
			if (isSensitiveRepositoryPath(prefix + path)) skippedSensitive.add(prefix + path);
			else if (!under(found, path)) found.push(path);
		}
		return found;
	};
	for (const path of explicitDependencies) {
		const stat = statAt(resolveInput(path));
		if (!stat?.isDirectory() || stat.isSymbolicLink() || tracked.some(entry => entry === path || entry.startsWith(`${path}/`))) fail(`dependency must be an existing ignored directory without tracked files: ${path}`);
	}
	const dependencies = dependencyDirectories(source, "", explicitDependencies), linkedDependencies = new Set(dependencies);
	// S24: tools in a linked worktree find dependencies the worktree lacks in the main worktree by walking up. The main
	// worktree is the first `git worktree list` entry whose own Git directory is the common directory (never a bare
	// one); each of its dependency directories the linked worktree has no path for, tracked or not, is mirrored from it.
	// S26: without a usable main worktree preparation proceeds as before and the receipt says why there is no fallback.
	let mainWorktreeFallback;
	const mainWorktree = () => {
		try {
			const listed = git(source, ["worktree", "list", "--porcelain"]).match(/^worktree (.*)$/m)[1], main = realpathSync(listed);
			if (main !== source && statSync(main).isDirectory() && realpathSync(git(main, ["rev-parse", "--show-toplevel"]).trim()) === main &&
				realpathSync(git(main, ["rev-parse", "--absolute-git-dir"]).trim()) === commonDir) return { main, listed };
			mainWorktreeFallback = `unavailable: ${listed} is not this clone's main worktree`;
		} catch (error) { mainWorktreeFallback = `unavailable: ${String(error.stderr || error.message).trim().split("\n")[0]}`; }
		return undefined;
	};
	const fallback = linked ? mainWorktree() : undefined;
	const mainDependencies = fallback ? dependencyDirectories(fallback.main, "") : [];
	// Only a real path in the linked worktree shadows the main install. A link there (typically node_modules pointing at the
	// main worktree's install; a junction on Windows) is never a dependency directory and is never followed: it neither
	// suppresses the fallback nor reaches the scratch, which gets the validated main install wherever the link points.
	// dependencyDirectories already drops such a link (POSIX: Git never lists it; Windows: Git lists the junction as an
	// ignored directory and the lstat filter removes it), so `under(dependencies, path)` cannot suppress the fallback;
	// `shadows` independently refuses to let any linked path count as a shadowing install.
	const shadows = path => { try { return !lstatSync(join(source, path)).isSymbolicLink(); } catch { return false; } };
	const fallbackDependencies = mainDependencies
		.filter(path => !shadows(path) && !under(dependencies, path) && !tracked.some(entry => under([path], entry) || under([entry], path)));
	for (const path of fallbackDependencies) linkedDependencies.add(path);

	// Unstaged tracked changes: Git materializes the index; only the differing working bytes are copied.
	// A gitlink path is a submodule directory: its own changes are never copied, only reported as drift.
	// diff-files never refreshes the index (`git diff` rewrites it for a touched file); a stat-only change is copied.
	for (const path of names(git(source, ["diff-files", "--name-only", "-z", "--no-renames"]))) {
		if (skippedSensitive.has(path) || gitlinks.has(path)) continue;
		const absolute = resolveInput(path), stat = statAt(absolute);
		if (!stat) removed.push(path);
		else if (stat.isSymbolicLink()) links.set(path, readlinkSync(absolute));
		else if (stat.isFile()) addFile(path, absolute, stat);
		else fail("unsupported tracked file replaced by directory; no implicit untracked expansion");
	}
	function collect(path) {
		const absolute = resolveInput(path), stat = statAt(absolute);
		if (!stat) fail(`required input missing: ${path}`);
		if (under(dependencies, path)) return; // present through the dependency link
		if (stat.isSymbolicLink()) {
			let target;
			try { target = realpathSync(absolute); } catch { /* dangling */ }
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
	// Without a remote, no probe can push or fetch toward the source.
	const clone = (from, dir) => { git(scratch, ["clone", "--shared", "--no-checkout", "--template=", "--", from, dir]); git(dir, ["remote", "remove", "origin"]); };
	// Writes never pass through a link the preparer created (a dependency link leads into the source).
	const target = (root, path) => {
		for (let current = dirname(join(root, path)); current !== root; current = dirname(current)) {
			if (statAt(current)?.isSymbolicLink()) fail(`unsupported input inside a linked dependency: ${path}`);
		}
		mkdirSync(dirname(join(root, path)), { recursive: true });
		return join(root, path);
	};
	// `repository` is the source checkout `dir` mirrors; `record` collects the candidate tree's submodules for the receipt.
	const materialize = (dir, entries, repository, prefix, record) => {
		// Without entries the index already holds the tree to materialize (the baseline's read-tree HEAD).
		if (entries !== undefined) { git(dir, ["read-tree", "--empty"]); if (entries) git(dir, ["update-index", "-z", "--index-info"], entries); }
		const index = names(git(dir, ["ls-files", "--stage", "-z"])).map(entry => entry.match(/^(\d{6}) ([a-f0-9]+) \d\t(.*)$/s));
		const hidden = index.filter(([, , , path]) => isSensitiveRepositoryPath(prefix + path)), shown = index.filter(entry => !hidden.includes(entry));
		for (const [, , , path] of hidden) skippedSensitive.add(prefix + path);
		// Gitlinks are never handed to checkout-index: each becomes its own clone below.
		const regular = shown.filter(([, mode]) => mode !== "160000").map(([, , , path]) => path);
		if (regular.length) git(dir, ["checkout-index", "-f", "-z", "--stdin"], regular.join("\0") + "\0");
		// Tracked sensitive paths stay in the index and HEAD (receipt contract) but are hidden from the scratch working tree.
		if (hidden.length) git(dir, ["update-index", "--skip-worktree", "-z", "--stdin"], hidden.map(([, , , path]) => path).join("\0") + "\0");
		for (const [, mode, commit, path] of shown) if (mode === "160000") submodule(dir, path, commit, repository, prefix, record);
	};
	// An initialized source submodule is shared-cloned at the commit the index records; an uninitialized one is the
	// empty directory Git leaves. Its unstaged changes are not copied: drift reports them.
	const submodule = (dir, path, commit, repository, prefix, record) => {
		const from = join(repository, path), at = target(dir, path), name = prefix + path, dotGit = statAt(join(from, ".git"));
		let initialized = false;
		if (statAt(from)?.isDirectory() && dotGit && !dotGit.isSymbolicLink() && (dotGit.isDirectory() || dotGit.isFile())) {
			try { initialized = realpathSync(git(from, ["rev-parse", "--show-toplevel"]).trim()) === realpathSync(from); }
			catch { fail(`submodule ${name}: source is not a readable Git repository`); }
		}
		if (!initialized) { mkdirSync(at, { recursive: true }); record?.push({ path: name, commit, drift: false }); return; }
		try { git(from, ["cat-file", "-e", `${commit}^{commit}`]); } catch { fail(`submodule ${name}: recorded commit ${commit} is not in the source submodule`); }
		record?.push({ path: name, commit, drift: git(from, ["rev-parse", "HEAD"]).trim() !== commit || git(from, ["status", "--porcelain"]) !== "" });
		clone(from, at);
		git(at, ["update-ref", "--no-deref", "HEAD", commit]);
		git(at, ["read-tree", "HEAD"]);
		materialize(at, undefined, from, `${name}/`, record);
		const own = dependencyDirectories(from, `${name}/`);
		for (const dependency of own) linkedDependencies.add(`${name}/${dependency}`);
		mirror(at, from, own, `${name}/`);
	};
	// Every spelling of the source path an editable install may carry; a mention not followed by a name character
	// (so `repo-other` is no mention) that survives retargeting cannot be retargeted safely.
	// `tree` is the checkout a mirrored venv belongs to: the source, or the main worktree for S24 fallbacks.
	const editableTree = (...paths) => {
		const aliases = [...new Set(paths)];
		return { aliases, mentions: new RegExp(`(${[...new Set(aliases.flatMap(alias => [alias, alias.replaceAll("\\", "\\\\"), alias.replaceAll("\\", "/")]))]
			.map(alias => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}_.\\- ])`, win32 ? "iu" : "u") };
	};
	const sourceTree = editableTree(source, resolve(sourceArg));
	const retargetedEditables = new Set();
	// An editable install names the source tree in a .pth path line or a plain string literal of a .pth import line or
	// an __editable__ finder module; each such path is rewritten to the same path under `top` (the scratch tree).
	const retargetEditable = (text, pth, top, { aliases }) => {
		const retarget = value => {
			if (!isAbsolute(value)) return undefined;
			let real = resolve(value);
			try { real = realpathSync(real); } catch { /* a missing path still retargets by its spelling */ }
			for (const full of [real, resolve(value)]) for (const alias of aliases) {
				const rel = relative(alias, full);
				if (rel === "" || inside(alias, full)) return join(top, rel);
			}
			return undefined;
		};
		const literals = line => line.replace(PY_STRING, (whole, quote, body) => {
			let plain = true;
			const value = body.replace(/\\(.)/g, (escape, char) => { if (!"\\'\"".includes(char)) plain = false; return char; });
			const to = plain && retarget(value);
			return to ? `'${to.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'` : whole;
		});
		if (!pth) return literals(text);
		// site.py reads a .pth line by line: `import` lines run, `#` lines are comments, any other line is a path.
		return text.split("\n").map(line => {
			const body = line.endsWith("\r") ? line.slice(0, -1) : line, end = line.slice(body.length);
			if (/^import[ \t]/.test(body)) return literals(body) + end;
			const to = !body.startsWith("#") && retarget(body.trimEnd());
			return to ? to + end : line;
		}).join("\n");
	};
	const link = (to, at) => {
		const directory = statAt(to) ? statSync(to).isDirectory() : false;
		try { symlinkSync(to, at, win32 ? (directory ? "junction" : "file") : undefined); }
		catch (error) { if (win32 && !directory && statAt(to)) copyFileSync(to, at); else throw error; }
	};
	// Each dependency directory becomes a real directory whose entries link to the source entries. A link that
	// leads back into the repository outside every dependency (a workspace package) is retargeted into the scratch tree;
	// `all` is every dependency directory of `repository` (S25: the main worktree's, not only those mirrored from it).
	// A Python virtual environment is mirrored down to site-packages: editable installs naming the source tree are
	// rewritten to name the scratch tree, and their compiled finders are left for Python to rebuild in the scratch.
	const mirror = (root, repository, owned, prefix, tree = sourceTree, all = owned) => {
		const top = join(root, ...prefix.split("/").filter(Boolean).map(() => ".."));
		const walk = (path, venv) => {
			mkdirSync(target(root, `${path}/.`), { recursive: true });
			const within = venv === undefined ? undefined : path.slice(venv.length + 1);
			for (const entry of readdirSync(join(repository, path)).sort()) {
				remaining();
				const relativePath = `${path}/${entry}`, absolute = join(repository, relativePath), stat = lstatSync(absolute);
				if (isSensitiveRepositoryPath(prefix + relativePath)) { skippedSensitive.add(prefix + relativePath); continue; }
				if (stat.isDirectory() && (entry.startsWith("@") || (within !== undefined && VENV_MIRRORED.test(within ? `${within}/${entry}` : entry)))) { walk(relativePath, venv); continue; }
				if (within !== undefined && /\/__pycache__$/.test(within) && entry.startsWith("__editable__")) continue;
				if (stat.isFile() && SITE_PACKAGES.test(within ?? "") && /^__editable__.*\.py$|\.pth$/.test(entry)) {
					const text = readFileSync(absolute, "utf8"), rewritten = retargetEditable(text, entry.endsWith(".pth"), top, tree);
					if (tree.mentions.test(rewritten)) fail(`editable install cannot be retargeted into the scratch: ${prefix + relativePath} ${tree === sourceTree ? "names the source repository" : `in the main worktree ${tree.aliases[0]} names that worktree`} outside a path line or plain string literal`);
					if (rewritten !== text) { writeFileSync(join(root, relativePath), rewritten); retargetedEditables.add(prefix + relativePath); continue; }
				}
				let to = absolute;
				if (stat.isSymbolicLink()) {
					try { to = realpathSync(absolute); } catch { continue; } // a dangling dependency link resolves nowhere
					const repositoryPath = relative(repository, to).split(sep).join("/");
					// Inside a venv, a link into the venv itself (lib64 -> lib) reaches the mirrored scratch directories.
					if (inside(repository, to) && (!under(all, repositoryPath) || (venv !== undefined && inside(join(repository, venv), to)))) to = join(root, repositoryPath);
				}
				link(to, join(root, relativePath));
			}
		};
		for (const dependency of owned) walk(dependency, statAt(join(repository, dependency, "pyvenv.cfg"))?.isFile() ? dependency : undefined);
	};

	const work = join(scratch, "work"), submodules = [];
	clone(source, work);
	if (git(work, ["rev-parse", "HEAD"]).trim() !== head) fail("source HEAD changed during preparation");
	if (plan.baseline) git(work, ["cat-file", "-e", `${plan.baseline}^{commit}`]);
	materialize(work, staged, source, "", submodules);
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
	mirror(work, source, dependencies, "");
	const fallbackTree = fallback && editableTree(fallback.main, resolve(fallback.listed));
	if (fallback) mirror(work, fallback.main, fallbackDependencies, "", fallbackTree, mainDependencies);
	let baselineWork, dependencyManifestChanges;
	if (plan.baseline) {
		baselineWork = join(scratch, "baseline");
		clone(source, baselineWork);
		git(baselineWork, ["update-ref", "--no-deref", "HEAD", plan.baseline]);
		git(baselineWork, ["read-tree", "HEAD"]);
		materialize(baselineWork, undefined, source, "");
		mirror(baselineWork, source, dependencies, "");
		if (fallback) mirror(baselineWork, fallback.main, fallbackDependencies, "", fallbackTree, mainDependencies);
		// Both trees share the installed dependencies; name the manifests that differ so baseline results are read with that in mind.
		dependencyManifestChanges = names(git(work, ["diff", "--name-only", "-z", "--no-renames", plan.baseline, "--"])).filter(path => DEPENDENCY_MANIFEST.test(path)).sort();
	}
	if (git(work, ["ls-files", "--stage", "-z"]) !== staged || hash(readFileSync(indexPath)) !== indexHash || git(source, ["rev-parse", "HEAD"]).trim() !== head ||
		[...files.values()].some(file => hash(readFileSync(file.absolute)) !== file.digest) || removed.some(path => statAt(join(source, path))) ||
		[...links].some(([path, to]) => { const stat = statAt(join(source, path)); return !stat?.isSymbolicLink() || readlinkSync(join(source, path)) !== to; })) fail("source/index changed or copied index differs; no probes permitted");
	remaining();
	// JSON.stringify omits undefined fields, so baselineWork and dependencyManifestChanges appear only with a baseline,
	// and mainWorktreeFallback only for a linked worktree whose main worktree could not be used.
	console.log(JSON.stringify({ status: "ready", work, baselineWork, head, baseline: plan.baseline ?? head, fileCount: files.size + links.size, payloadBytes,
		linkedDependencies: [...linkedDependencies].sort(), retargetedEditables: [...retargetedEditables].sort(), submodules, dependencyManifestChanges, mainWorktreeFallback,
		durationMs: performance.now() - started, excludedRuntimeArtifacts, skippedSensitive: [...skippedSensitive].sort(), probesRun: 0 }));
} catch (error) {
	console.log(JSON.stringify({ status: "setup-failed", scratch, reason: error instanceof Error ? error.message : String(error),
		probesRun: 0, unrunChecks: Array.isArray(plan?.checks) ? plan.checks : [], payloadBytes, durationMs: performance.now() - started }));
	process.exitCode = 1;
}
