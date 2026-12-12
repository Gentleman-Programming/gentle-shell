import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { namesExistingFeatureDocumentTask } from "./bounded-writer-admission.ts";
import { contextBackstopReached, type MeasuredContext } from "./context-backstop.ts";

// odd/tasks/verifier-admission.md: the Verification rule reserves the independent verifier for a change that names a
// Task Size high-risk item, yet a bench run still launched it on a small, not high-risk task. In the primary session a
// verifier launch is admitted only when its task or context declares a named high-risk item, carries a task of an
// existing feature document (the same lines writer admission accepts), or the parent's measured context reaches the
// context backstop. The agent catalog has no generic verifier alias, so only `gentle-ai-verify` is gated.
export const VERIFIER_NAMES = ["gentle-ai-verify"];
// A declaration that starts a line (optionally as a list item) or a sentence (after `.`, `!` or `?` and a space) with
// `Risk:` whose first entry is `item N` with N in 1-6, allowing optional Markdown emphasis/code-span markers (`*`, `_`,
// `` ` ``) around `Risk:` and/or `item N`, for example `Risk: item 3 (shared parser)`, `**Risk: item 2** (auth guard)`,
// `- Risk: item 2, item 3 (reason)` or `... on top of ebf3f35. Risk: item 1 (migration)`. `Risk: none` and a mention
// inside a sentence ("Do not write Risk: item 3") do not start one. The capture is the first named item.
const HIGH_RISK_ITEM_LINE = /(?:^[ \t]*(?:[-*+][ \t]+)?|[.!?][ \t]+)[*_`]{0,3}Risk[*_`]{0,3}:[*_`]{0,3}[ \t]*[*_`]{0,3}item[ \t]+([1-6])(?!\d)/m;
export const VERIFIER_RISK_REJECTION =
	"An independent verifier runs only for a change that declares a named high-risk item (`Risk: item N` from the Task Size list in the task). A supported `Risk: item N` declaration starts a line (optionally after a list marker like `- `) or a sentence (after `.`, `!` or `?` and a space), for example `Risk: item 2 (authorization tokens)`; a declaration after another separator such as `; ` or `,` is not recognized. No supported `Risk: item N` declaration was recognized in the launch `task` or `context`: run its focused test and suite inline yourself now; do not retry the launch, and never add a Risk line or create a feature document only to get a verifier admitted.";

// The first high-risk item a text declares with the admission grammar, or undefined when it declares none.
export function declaredHighRiskItem(text: string): number | undefined {
	const match = HIGH_RISK_ITEM_LINE.exec(text);
	return match ? Number(match[1]) : undefined;
}

export function isVerifierLaunch(input: unknown): input is Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const agent = (input as Record<string, unknown>).agent;
	return typeof agent === "string" && VERIFIER_NAMES.includes(agent);
}

export function rejectUnriskedVerifierLaunch(
	input: unknown,
	options: { root: string; contextUsage: MeasuredContext | undefined; env?: Readonly<Record<string, string | undefined>> },
): { block: true; reason: string } | undefined {
	if (!isVerifierLaunch(input)) return undefined;
	const values = [input.task, input.context];
	if (values.some(value => typeof value === "string" && HIGH_RISK_ITEM_LINE.test(value))) return undefined;
	if (namesExistingFeatureDocumentTask(values, options.root)) return undefined;
	if (contextBackstopReached(options.contextUsage, options.env)) return undefined;
	return { block: true, reason: VERIFIER_RISK_REJECTION };
}

// odd/tasks/verifier-shared-preparation.md S21: after the risk admission passes, the runtime checks the verifier's
// required inputs and tools before launch, so a handoff the verifier cannot use is returned as `missing input` instead
// of failing mid-setup. Only definite misses count: a commit-looking id labelled baseline/base/candidate that Git says
// is not a valid object, the packaged preparer, `git` and `node` on PATH, and the first executable of each probe
// command form the handoff labels. Anything the preflight cannot parse is admitted. It runs only `git cat-file` and
// PATH lookups, never a project command.
export const VERIFIER_PREPARER_PATH = fileURLToPath(new URL("../scripts/prepare-verifier.mjs", import.meta.url));

// `Baseline: <id>`, `baseline commit <id>`, `candidate worktree <path>`, `base is <id>`: the first token after the label.
const COMMIT_LABEL = /\b(baseline|base|candidate)\b(?:[ \t]+(?:commit|ref|sha|revision|worktree|checkout))?[ \t]*(?:[:=]|\bis\b|\bat\b)?[ \t]*`?([^\s`,;()]+)/gi;
// A hex id of 7-64 characters with a digit and a letter, so neither an all-letter word such as `defaced` nor a number
// such as `1500000` is taken for a commit.
const COMMIT_ID = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}$/i;
// An absolute POSIX or Windows path in the handoff; a commit named next to one may belong to that other repository.
const ABSOLUTE_PATH = /(?:^|[\s`'"(=])((?:\/|[A-Za-z]:[\\/])[^\s`'"(),;]+)/g;
// `Probe:`, `Probe commands:`, `Probes (tests, CLI):` — a colon label naming the probe command forms.
// Only an explicit probe label at the start of a line names command forms; generic "Checks:"/"Commands:" labels name
// behaviors and scripts as often as commands, so they are never read as executables (native review R3-001).
const PROBE_LABEL = /^[ \t]*(?:[-*+][ \t]+)?probes?(?:[ \t]+(?:commands?|command[ \t]+forms?|forms?))?(?:[ \t]*\([^)\n]*\))?[ \t]*:/i;
// Project-local tool directories a probe may run from without being on PATH.
const PROJECT_BINS = ["node_modules/.bin", ".venv/bin", "venv/bin", ".venv/Scripts", "venv/Scripts", "vendor/bin"];
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const PLAIN_WORD = /^[\w@%+=:,./~-]+$/;
// Builtins that make up a whole segment (`cd x && ...`); the executable follows in a later segment.
const SEGMENT_BUILTINS = new Set(["cd", "pushd", "popd", "export", "set", "unset", "source", ".", "true", "false", ":", "echo", "printf", "test", "[", "ulimit", "umask", "read", "alias", "shopt"]);
// Prefixes that run the next word as the command.
const COMMAND_PREFIXES = new Set(["env", "time", "exec", "command", "nohup"]);
// Builtins and keywords whose command the preflight cannot read.
const UNREADABLE_BUILTINS = new Set(["eval", "builtin", "if", "for", "while", "until", "case", "function", "!", "{"]);
const MISSING_INPUT_INSTRUCTION = "The verifier was not launched. Fix each item (name an existing commit or worktree, make the tool available on PATH, or correct the probe command) and relaunch, or ask the human for it.";

type Env = Readonly<Record<string, string | undefined>>;
type Run = (command: string, args: string[], cwd: string) => { status: number | null; stderr: string; error?: Error };

function envValue(env: Env, key: string): string | undefined {
	if (process.platform !== "win32") return env[key];
	const name = Object.keys(env).find(candidate => candidate.toUpperCase() === key);
	return name === undefined ? undefined : env[name];
}

function onPath(name: string, env: Env, exists: (path: string) => boolean): boolean {
	const extensions = process.platform === "win32" ? ["", ...(envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
	return (envValue(env, "PATH") ?? "").split(delimiter).map(dir => dir.replace(/^"|"$/g, "")).filter(Boolean)
		.some(dir => extensions.some(extension => exists(join(dir, name + extension))));
}

// The probe command forms in backticks after a probe colon label: the spans after it on its line, or,
// when the label ends its line, the first span of each list item below it.
function probeCommands(text: string): string[] {
	const commands: string[] = [];
	const lines = text.split(/\r?\n/);
	lines.forEach((line, index) => {
		const label = PROBE_LABEL.exec(line);
		if (!label) return;
		const rest = line.slice(label.index + label[0].length);
		if (rest.trim() !== "") {
			for (const span of rest.matchAll(/`([^`\n]+)`/g)) commands.push(span[1]);
			return;
		}
		for (const next of lines.slice(index + 1)) {
			if (!LIST_ITEM.test(next)) break;
			const span = /`([^`\n]+)`/.exec(next);
			if (span) commands.push(span[1]);
		}
	});
	// A single word (`S1`, `lint`, `test:unit`) names a check or script, not a command, unless it is a path.
	return commands.filter(command => /^(?:\.{1,2})?\//.test(command.trim()) || command.trim().split(/\s+/).length >= 2);
}

// Existing directories the handoff names outside the launch cwd: a commit may belong to one of those repositories.
function outsideDirectories(text: string, cwd: string): string[] {
	const real = (path: string) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
	const root = real(cwd), found: string[] = [];
	for (const [, raw] of text.matchAll(ABSOLUTE_PATH)) {
		const path = raw.replace(/[.:!?]+$/, "");
		try { if (!statSync(path).isDirectory()) continue; } catch { continue; }
		const rel = relative(root, real(path));
		if ((rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) && !found.includes(path)) found.push(path);
	}
	return found;
}

// The first executable a command runs, skipping `VAR=val`, `env` and similar prefixes, and builtin segments such as
// `cd x &&`; undefined when the command is not a plain form the preflight can read.
function firstExecutable(command: string): { name: string; afterCd: boolean } | undefined {
	let afterCd = false;
	for (const segment of command.split(/&&|\|\||;|\|/)) {
		const words = segment.trim().split(/\s+/).filter(Boolean);
		let index = 0;
		while (index < words.length) {
			const word = words[index];
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) index += 1;
			else if (COMMAND_PREFIXES.has(word)) {
				index += 1;
				while (index < words.length && (words[index].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]))) {
					if (/^-(?:S|-split-string)/.test(words[index])) return undefined;
					index += /^-[uC]$/.test(words[index]) ? 2 : 1;
				}
			} else break;
		}
		const name = words[index];
		if (name === undefined) continue;
		if (UNREADABLE_BUILTINS.has(name)) return undefined;
		if (SEGMENT_BUILTINS.has(name)) {
			if (name === "cd" || name === "pushd") afterCd = true;
			continue;
		}
		return PLAIN_WORD.test(name) ? { name, afterCd } : undefined;
	}
	return undefined;
}

function defaultRun(env: Env): Run {
	return (command, args, cwd) => {
		const result = spawnSync(command, args, { cwd, env: { ...env, LC_ALL: "C", LANGUAGE: "C", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 5000 });
		return { status: result.status, stderr: result.stderr ?? "", error: result.error };
	};
}

// The missing inputs of a verifier launch, one human-readable item each; empty when nothing is definitely missing or
// the launch is not a verifier launch.
export function preflightVerifierLaunch(
	input: unknown,
	options: { cwd: string; env: Env; exists?: (path: string) => boolean; run?: Run },
): string[] {
	if (!isVerifierLaunch(input)) return [];
	const exists = options.exists ?? existsSync;
	const run = options.run ?? defaultRun(options.env);
	const text = [input.task, input.context].filter((value): value is string => typeof value === "string").join("\n");
	const missing: string[] = [];
	// An environment without PATH at all cannot be judged (no real launch has one); an empty PATH finds nothing.
	const pathKnown = envValue(options.env, "PATH") !== undefined;
	const gitOnPath = !pathKnown || onPath("git", options.env, exists);
	if (pathKnown && gitOnPath) {
		const elsewhere = outsideDirectories(text, options.cwd);
		const checked = new Set<string>();
		for (const [, label, raw] of text.matchAll(COMMIT_LABEL)) {
			const id = raw.replace(/[.:!?]+$/, "");
			const kind = label.toLowerCase() === "candidate" ? "candidate" : "baseline";
			if (!COMMIT_ID.test(id) || checked.has(`${kind} ${id}`)) continue;
			checked.add(`${kind} ${id}`);
			const result = run("git", ["cat-file", "-e", `${id}^{commit}`], options.cwd);
			// Only Git's own verdict that the object is not a commit counts; a non-repository, an ambiguous short id or a
			// spawn failure cannot be judged.
			if (result.error || result.status === 0 || !/Not a valid object name/.test(result.stderr) || /ambiguous/i.test(result.stderr)) continue;
			// A commit of another repository the handoff names resolves there; a directory that is not a repository resolves nothing.
			if (elsewhere.some(directory => run("git", ["cat-file", "-e", `${id}^{commit}`], directory).status === 0)) continue;
			missing.push(`${kind} commit ${id} does not resolve in ${options.cwd} (\`git cat-file -e ${id}^{commit}\` failed)`);
		}
	}
	if (!exists(VERIFIER_PREPARER_PATH)) missing.push(`the verifier preparer helper ${VERIFIER_PREPARER_PATH} is missing`);
	if (!gitOnPath) missing.push("`git` is not on PATH");
	if (pathKnown && !onPath("node", options.env, exists)) missing.push("`node` is not on PATH");
	const named = new Set<string>();
	for (const command of probeCommands(text)) {
		const executable = firstExecutable(command);
		if (!executable || named.has(executable.name) || (!pathKnown && !/[\\/]/.test(executable.name))) continue;
		named.add(executable.name);
		const found = /[\\/]/.test(executable.name)
			? executable.afterCd || exists(resolve(options.cwd, executable.name))
			: onPath(executable.name, options.env, exists) || exists(join(options.cwd, executable.name)) || PROJECT_BINS.some(bin => exists(join(options.cwd, bin, executable.name)));
		if (!found) missing.push(`probe executable \`${executable.name}\` (from \`${command}\`) is not on PATH or in the repository`);
	}
	return missing;
}

export function verifierMissingInputReason(missing: readonly string[]): string {
	return ["missing input:", ...missing.map(item => `- ${item}`), MISSING_INPUT_INSTRUCTION].join("\n");
}
