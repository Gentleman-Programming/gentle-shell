// Recognizable executable forms only. This is deliberately not a shell/SQL
// interpreter or a sandbox: no expansion, script loading or remote inspection.
const DESTRUCTION_KIND = { DATABASE: "database", FILESYSTEM: "filesystem", GIT: "git" } as const;
type DestructionKind = (typeof DESTRUCTION_KIND)[keyof typeof DESTRUCTION_KIND];
export interface DestructiveCommandMatch {
	kind: DestructionKind;
	triggerIndex: number;
	hardDeny: boolean;
	/**
	 * Literal targets of a direct, top-level, unwrapped and unquoted recursive
	 * `rm` that runs before every other segment of the command; absent otherwise.
	 */
	removalTargets?: readonly string[];
}
export interface Token {
	value: string;
	raw: string;
	operator: boolean;
	index: number;
}
const separators = new Set([";", "&&", "||", "|", "&", "\n", "(", ")"]);
// Separators after which the next segment starts only once this one finished.
// Pipes, background jobs and subshell parentheses run segments concurrently or
// out of textual order.
const SEQUENTIAL_SEPARATORS = new Set(["", ";", "&&", "||", "\n"]);

/** Literal, named heredocs are data, not executable shell segments; offsets are preserved. */
function blankHeredocs(command: string): string {
	return command.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g, (raw) => {
		const headerLength = raw.indexOf("\n") + 1;
		return raw.slice(0, headerLength) + " ".repeat(raw.length - headerLength);
	});
}

/** Keep quoted arguments intact so harmless prose is never treated as a command. */
export function tokenize(command: string, blank = true): Token[] {
	const tokens: Token[] = [];
	if (blank) command = blankHeredocs(command);
	const pattern = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s;&|()'"\\])+|&&|\|\||[;&|()\n]/g;
	for (const match of command.matchAll(pattern)) {
		const raw = match[0];
		const value = raw.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g,
			(_raw, double: string | undefined, single: string | undefined, escaped: string | undefined) => {
				if (double !== undefined) return double.replace(/\\(["\\$`\n])/g, (_escape, char: string) => char === "\n" ? "" : char);
				return single ?? escaped ?? "";
			});
		tokens.push({ value, raw, operator: separators.has(raw), index: match.index });
	}
	return tokens;
}
const executable = (value: string) => value.split("/").at(-1) ?? value;

const WRAPPER_VALUE_OPTIONS: Record<string, readonly string[]> = {
	env: ["-u", "--unset", "-C", "--chdir"],
	sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "--user", "--group", "--host", "--prompt", "--chdir"],
	timeout: ["-s", "--signal", "-k", "--kill-after"],
	xargs: ["-n", "-I", "-P", "--max-args", "--replace", "--max-procs"],
};
const WRAPPERS = ["env", "sudo", "command", "exec", "nohup", "timeout", "xargs"];
// gentle-pi#2285: unquoted reserved words that open a compound body or a
// condition are followed by a command in command position.
const RESERVED_WORDS = new Set(["then", "else", "elif", "do", "{", "!", "if", "while", "until"]);

/** Index of the executable token after reserved words, assignments and familiar wrappers. */
export function headCursor(segment: readonly Token[], onAssignment?: (token: Token) => void, onWrapper?: (name: string) => void): number {
	let cursor = 0;
	while (cursor < segment.length && segment[cursor].raw === segment[cursor].value && RESERVED_WORDS.has(segment[cursor].value)) cursor++;
	while (cursor < segment.length) {
		const value = segment[cursor].value;
		if (/^[A-Za-z_][A-Za-z_0-9]*=/.test(value)) {
			onAssignment?.(segment[cursor]);
			cursor++;
			continue;
		}
		const name = executable(value);
		if (!WRAPPERS.includes(name)) break;
		onWrapper?.(name);
		cursor++;
		while (cursor < segment.length && segment[cursor].value.startsWith("-")) {
			const flag = segment[cursor++].value;
			if (flag === "--") break;
			if (WRAPPER_VALUE_OPTIONS[name]?.includes(flag)) cursor++;
		}
		if (name === "timeout") cursor++;
	}
	return cursor;
}

// gentle-shell#2174: commands whose arguments are searched, printed or viewed
// text, never executed and never fed to an executor. `sed` is absent on
// purpose: GNU sed executes scripts through `e` with any delimiter or address.
// The exemption applies only when EVERY segment head is in DATA_COMMANDS or
// INERT_COMMANDS, so an unknown consumer (`| at now`, `&& ./x.sh`) keeps the
// lexical guard: a missing entry costs a dialog, never a bypass.
const DATA_COMMANDS = new Set([
	"grep", "egrep", "fgrep", "rg", "ag", "ack", "echo", "printf", "cat", "head", "tail", "less", "more",
	"wc", "sort", "uniq", "cut", "tr", "jq", "diff", "ls", "file", "stat",
]);
const INERT_COMMANDS = new Set(["cd", "pwd", "true", "false", "test", "[", "mkdir", "touch"]);
// gentle-shell#1202: read-only subcommands that neither execute nor re-route
// text. A segment headed by one of these no longer makes the whole line opaque,
// provided nothing is piped into it and nothing precedes the head (assignments,
// wrappers) or follows `git` besides `-C <path>` / `--no-pager`. `push` and
// `rebase` are the guarded operations themselves: they match lexically on their
// own text and run only their own literal arguments. Every such segment must be
// free of `$`: a masked data substitution could smuggle in options such as
// `--receive-pack=` or `-x`.
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show", "rev-parse", "rev-list", "ls-files", "describe"]);
const LITERAL_GIT = new Set(["push", "rebase"]);
const READ_ONLY_GH = new Map([["pr", ["view", "list", "checks", "diff", "status"]], ["issue", ["view", "list", "status"]], ["run", ["view", "list"]]]);

/**
 * True when the segment at `cursor` is a top-level, literal `git` or `gh`
 * command that reads only (or a literal push/rebase the YOLO waiver already
 * judges on its own), so it cannot turn a sibling data argument into an action.
 * Piped-into, nested or `$`-bearing segments are never eligible.
 */
function readOnlyVcsSegment(segment: readonly Token[], cursor: number, pipedInto: boolean, literal: boolean): boolean {
	if (pipedInto || !literal || cursor !== 0) return false;
	const name = segment[0].value;
	if (name !== "git" && name !== "gh") return false;
	if (segment.some((token) => token.value !== token.raw)) return false;
	if (name === "gh") return READ_ONLY_GH.get(segment[1]?.value)?.includes(segment[2]?.value) ?? false;
	let index = 1;
	while (index < segment.length) {
		if (segment[index].value === "--no-pager") index++;
		else if (segment[index].value === "-C" && index + 1 < segment.length) index += 2;
		else break;
	}
	const subcommand = segment[index]?.value;
	return READ_ONLY_GIT.has(subcommand) || LITERAL_GIT.has(subcommand);
}
const HEREDOC_RE = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g;

type Ranges = Array<readonly [number, number]>;
// A simple `$(...)`: no nested substitution, quoting, expansion or escapes in its body.
const SIMPLE_SUBSTITUTION_RE = /\$\(([^()'"`$\\]*)\)/g;

/**
 * Replace each simple `$(...)` whose body is itself only data and inert
 * commands with a same-length placeholder word, so offsets are preserved.
 * Such a substitution runs nothing guarded; its output is only more words.
 * Returns undefined when any substitution is not provably data, or when a
 * heredoc could expand one in its body.
 */
function maskDataSubstitutions(command: string): { masked: string; ranges: Ranges } | undefined {
	if (!command.includes("$(")) return { masked: command, ranges: [] };
	if (command.includes("<<")) return undefined;
	const ranges: Ranges = [];
	let opaque = false;
	const masked = command.replace(SIMPLE_SUBSTITUTION_RE, (raw: string, body: string, offset: number) => {
		const inner = dataRanges(body, true);
		if (inner === undefined) opaque = true;
		else ranges.push(...inner.map(([from, to]) => [offset + 2 + from, offset + 2 + to] as const));
		return "_".repeat(raw.length);
	});
	return opaque || masked.includes("$(") ? undefined : { masked, ranges };
}

/**
 * Byte ranges of the command that are plain arguments of a known data command
 * (gentle-shell#2174). A guarded or denied pattern matching only inside these
 * ranges is prose, not an operation. Returns no ranges, keeping every lexical
 * match, when the command is opaque: a command substitution that is not
 * itself only data commands, process substitution or backticks, an
 * interpreter or remote shell anywhere, or quoting the tokenizer cannot
 * account for.
 */
export function dataArgumentRanges(command: string): Ranges {
	return dataRanges(command) ?? [];
}

/**
 * Undefined means opaque; an empty list means only inert commands. A nested
 * (substitution) body admits data and inert commands only: its output is text
 * that can run, so an ordinary git or gh segment inside it proves nothing.
 */
function dataRanges(original: string, nested = false): Ranges | undefined {
	const substitutions = maskDataSubstitutions(original);
	if (substitutions === undefined) return undefined;
	const command = substitutions.masked;
	if (/`|[<>]\(/.test(command)) return undefined;
	// A heredoc counts only when its `<<` starts an unquoted token of the raw
	// command; quoted text such as `echo '<<x'` must not blank following lines.
	const rawStarts = new Set(tokenize(command, false).filter((token) => token.raw.startsWith("<<")).map((token) => token.index));
	const heredocs = [...command.matchAll(HEREDOC_RE)];
	if (heredocs.some((heredoc) => !rawStarts.has(heredoc.index))) return undefined;
	const blanked = blankHeredocs(command);
	const tokens = tokenize(command);
	const covered = new Uint8Array(blanked.length);
	for (const token of tokens) covered.fill(1, token.index, token.index + token.raw.length);
	for (let index = 0; index < blanked.length; index++) {
		if (!covered[index] && !/\s/.test(blanked[index])) return undefined;
	}
	const ranges: Ranges = [...substitutions.ranges];
	let start = 0;
	for (let end = 0; end <= tokens.length; end++) {
		if (end < tokens.length && !tokens[end].operator) continue;
		const segment = tokens.slice(start, end);
		start = end + 1;
		if (segment.length === 0) continue;
		// Only plain assignments, optionally after a flagless `env`, may precede
		// the head; every other wrapper or wrapper flag can change what runs.
		let cursor = 0;
		if (segment[0].value === "env") cursor++;
		while (cursor < segment.length && /^[A-Za-z_][A-Za-z_0-9]*=/.test(segment[cursor].value)) cursor++;
		const head = segment[cursor];
		// A segment of plain assignments only (`f=$(ls)`) runs no command.
		if (head === undefined && cursor > 0 && segment[0].value !== "env") continue;
		if (head === undefined || head.value !== head.raw) return undefined;
		const name = head.value;
		if (INERT_COMMANDS.has(name)) continue;
		if (!DATA_COMMANDS.has(name)) {
			// Output of an earlier segment may be piped into this one, also across
			// blank segments (`|` then newline, `|&`).
			let pipedInto = false;
			for (let back = end - segment.length - 1; back >= 0 && tokens[back].operator; back--) pipedInto ||= tokens[back].raw === "|";
			if (!nested && readOnlyVcsSegment(segment, cursor, pipedInto, !original.slice(segment[0].index, segment.at(-1)!.index + segment.at(-1)!.raw.length).includes("$"))) continue;
			return undefined;
		}
		ranges.push([head.index + head.raw.length, tokens[end]?.index ?? command.length]);
	}
	// A heredoc body belongs to the segment of its `<<` header, which the
	// header's trailing newline would otherwise split off. Only the body is
	// covered: the rest of the header line can hold further commands.
	for (const heredoc of heredocs) {
		const bodyStart = heredoc.index + heredoc[0].indexOf("\n") + 1;
		if (ranges.some(([from, to]) => heredoc.index >= from && heredoc.index < to)) ranges.push([bodyStart, heredoc.index + heredoc[0].length]);
	}
	return ranges;
}

function sqlDestroys(sql: string): boolean {
	// Mask quoted identifiers as non-keyword atoms, and remove comments and
	// strings. A table named "where" is not a predicate or a statement boundary.
	const code = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]/g,
		(raw) => /^["`\[]/.test(raw) ? "identifier" : " ");
	return code.split(";").some((statement) => {
		if (/^\s*(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW)\b|TRUNCATE\s+(?:TABLE\s+)?\S)/i.test(statement)) return true;
		if (!/^\s*DELETE\s+FROM\s+\S/i.test(statement)) return false;
		return !/\bWHERE\b/i.test(statement) || /\bWHERE\s+(?:1\s*=\s*1|TRUE)\s*$/i.test(statement.trim());
	});
}

/** Operands of a plain `rm` invocation, or undefined when any argument is quoted, escaped or disables root protection. */
function removalTargets(args: readonly Token[]): string[] | undefined {
	const targets: string[] = [];
	let options = true;
	for (const arg of args) {
		if (arg.raw !== arg.value || arg.value === "--no-preserve-root") return undefined;
		if (options && arg.value === "--") options = false;
		else if (options && arg.value.startsWith("-")) continue;
		else targets.push(arg.value);
	}
	return targets.length > 0 ? targets : undefined;
}

/**
 * Bodies of backtick command substitutions outside single quotes, with the
 * backslash escapes that backticks remove, and the offset of each opening
 * backtick. An unterminated substitution is a shell syntax error and runs
 * nothing, so it yields no body. Heredoc bodies stay data, as elsewhere.
 * A `#` at word start in a shell context outside quotes opens a comment to
 * end of line: quotes and backticks inside it are inert, as they are in the
 * shell (#3689). Word start follows only shell whitespace (space, tab,
 * newline) or an operator; a `$(` opener starts a new command word, while
 * its closing `)` does not end the enclosing shell word (an ordinary nested
 * subshell `)` keeps the operator behavior). Inside an unquoted `${...}` expansion word `#` and
 * `}` are literal except in a nested `$(...)` command substitution, where
 * comments are real again and its matching `)` ends the substitution without
 * closing the enclosing expansion (#3913). A `)` that terminates a `case`
 * pattern inside a command substitution is tracked as pattern syntax rather
 * than a substitution closer, and `<(...)`/`>(...)` process substitutions
 * also close as word-producing constructs rather than operators (#3913).
 */
function backtickBodies(command: string): Array<{ body: string; index: number; end: number }> {
	const bodies: Array<{ body: string; index: number; end: number }> = [];
	const text = blankHeredocs(command);
	type CaseStage = "awaitIn" | "pattern" | "body";
	type Context = { kind: "shell" | "expansion"; parens: number; cases: CaseStage[]; commandPosition: boolean };
	const shellContext = (): Context => ({ kind: "shell", parens: 0, cases: [], commandPosition: true });
	const contexts: Context[] = [shellContext()];
	const current = () => contexts[contexts.length - 1];
	const wordBoundary = (end: number) => end >= text.length || /[\s;&|()<>]/.test(text[end]);
	let quote: "'" | '"' | undefined;
	let inComment = false;
	let wordStart = true;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inComment) {
			if (char === "\n") {
				inComment = false;
				wordStart = true;
				if (current().kind === "shell") current().commandPosition = true;
			}
		} else if (quote === "'") {
			if (char === "'") quote = undefined;
		} else if (char === "\\") {
			index++;
			wordStart = false;
			if (quote === undefined && current().kind === "shell") current().commandPosition = false;
		} else if (char === "#" && quote === undefined && wordStart && current().kind === "shell") {
			inComment = true;
		} else if (char === "'" && quote === undefined) {
			quote = "'";
			wordStart = false;
			current().commandPosition = false;
		} else if (char === '"') {
			if (quote === undefined && current().kind === "shell") current().commandPosition = false;
			quote = quote === '"' ? undefined : '"';
			wordStart = false;
		} else if (char === "$" && quote === undefined) {
			// `${` opens a parameter expansion; `$(` opens a command substitution
			// where comments are real again; `$$` is the PID, so a following `{` is literal.
			let opensCommandSubstitution = false;
			if (current().kind === "shell") current().commandPosition = false;
			if (text[index + 1] === "{") {
				contexts.push({ kind: "expansion", parens: 0, cases: [], commandPosition: false });
				index++;
			} else if (text[index + 1] === "(") {
				contexts.push(shellContext());
				index++;
				opensCommandSubstitution = true;
			} else if (text[index + 1] === "$") {
				index++;
			}
			wordStart = opensCommandSubstitution;
		} else if ((char === "<" || char === ">") && text[index + 1] === "(" && quote === undefined) {
			// `<(...)` and `>(...)` run a nested command list like a substitution,
			// but their closing `)` ends part of a word.
			if (current().kind === "shell") current().commandPosition = false;
			contexts.push(shellContext());
			index++;
			wordStart = true;
		} else if (char === "}" && quote === undefined && current().kind === "expansion") {
			contexts.pop();
			wordStart = false;
		} else if (char === "(" && quote === undefined && current().kind === "shell" && contexts.length > 1 && current().cases.at(-1) === "pattern") {
			// An optional `(` opening a case pattern is pattern syntax, not a subshell.
			wordStart = true;
		} else if (char === "(" && quote === undefined && current().kind === "shell" && contexts.length > 1) {
			current().parens++;
			wordStart = true;
			current().commandPosition = true;
		} else if (char === ")" && quote === undefined && current().kind === "shell" && contexts.length > 1) {
			if (current().cases.at(-1) === "pattern") {
				current().cases[current().cases.length - 1] = "body";
				wordStart = true;
				current().commandPosition = true;
			} else if (current().parens > 0) {
				current().parens--;
				wordStart = true;
				current().commandPosition = true;
			} else {
				contexts.pop();
				wordStart = false;
				if (current().kind === "shell") current().commandPosition = false;
			}
		} else if (char === "`") {
			let end = index + 1;
			while (end < text.length && text[end] !== "`") end += text[end] === "\\" ? 2 : 1;
			if (end >= text.length) break;
			bodies.push({ body: text.slice(index + 1, end).replace(/\\([\\$`])/g, "$1"), index, end: end + 1 });
			index = end;
			wordStart = false;
			if (quote === undefined && current().kind === "shell") current().commandPosition = false;
		} else if (/[ \t\n;&|()<>]/.test(char)) {
			if (char === ";" && current().kind === "shell" && (text[index + 1] === ";" || text[index + 1] === "&") && current().cases.at(-1) === "body") {
				current().cases[current().cases.length - 1] = "pattern";
			}
			if (char === "\n" || char === ";" || char === "&" || char === "|" || char === "(" || char === ")") {
				if (current().kind === "shell") current().commandPosition = true;
			}
			wordStart = true;
		} else {
			if (quote === undefined && wordStart && current().kind === "shell") {
				const inSubstitution = contexts.length > 1;
				if (inSubstitution && text.startsWith("case", index) && wordBoundary(index + 4) && current().commandPosition) {
					current().cases.push("awaitIn");
					current().commandPosition = false;
				} else if (inSubstitution && text.startsWith("esac", index) && wordBoundary(index + 4) && current().commandPosition && (current().cases.at(-1) === "pattern" || current().cases.at(-1) === "body")) {
					current().cases.pop();
					current().commandPosition = false;
				} else if (inSubstitution && text.startsWith("in", index) && wordBoundary(index + 2) && current().cases.at(-1) === "awaitIn") {
					current().cases[current().cases.length - 1] = "pattern";
					current().commandPosition = false;
				} else if (["then", "else", "elif", "do", "if", "while", "until"].some((word) => text.startsWith(word, index) && wordBoundary(index + word.length))) {
					if (inSubstitution) current().commandPosition = true;
				} else if ((char === "!" || char === "{") && wordBoundary(index + 1)) {
					if (inSubstitution) current().commandPosition = true;
				} else {
					current().commandPosition = false;
				}
			}
			wordStart = false;
		}
	}
	return bodies;
}

export function recognizeDestructiveCommands(command: string, depth = 0): DestructiveCommandMatch[] {
	if (depth > 4) return [];
	const tokens = tokenize(command);
	const matches: DestructiveCommandMatch[] = [];
	let previous: Token[] = [];
	let previousSeparator = "";
	// True while every earlier segment was a leading literal recursive `rm`.
	let leadingRemovals = depth === 0;
	let start = 0;
	for (let end = 0; end <= tokens.length; end++) {
		if (end < tokens.length && !tokens[end].operator) continue;
		const segment = tokens.slice(start, end);
		// Assignments and familiar executable wrappers preserve command position.
		const cursor = headCursor(segment);
		const head = segment[cursor];
		const name = executable(head?.value ?? "");
		const args = segment.slice(cursor + 1).map((token) => token.value);
		const add = (kind: DestructionKind, hardDeny = false) => matches.push({ kind, hardDeny, triggerIndex: head.index });
		if (["sh", "bash", "zsh", "dash"].includes(name)) {
			const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
			if (flag >= 0 && args[flag + 1]) {
				// Nested offsets use the enclosing executable, which is stable even
				// when quote removal changes the payload's byte positions.
				matches.push(...recognizeDestructiveCommands(args[flag + 1], depth + 1).map((match) => ({ ...match, triggerIndex: head.index })));
			}
		}
		// `eval` runs its arguments joined by spaces, like a literal `sh -c` payload.
		if (name === "eval") {
			const payload = (args[0] === "--" ? args.slice(1) : args).join(" ");
			matches.push(...recognizeDestructiveCommands(payload, depth + 1).map((match) => ({ ...match, triggerIndex: head.index })));
		}
		if (["psql", "mysql", "mariadb", "sqlite3"].includes(name)) {
			const payloads = args.map((arg) => arg.replace(/^(?:--command|--execute)=/, ""));
			const heredoc = command.slice(head.index).match(/^[^\n]*<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)\n\2(?=\n|$)/);
			if (heredoc) payloads.push(heredoc[3]);
			if (previousSeparator === "|" && ["echo", "printf"].includes(executable(previous[0]?.value ?? ""))) {
				payloads.push(previous.slice(1).map((token) => token.value).join(" ").replace(/^%s\s*/, ""));
			}
			if (payloads.some(sqlDestroys)) add(DESTRUCTION_KIND.DATABASE);
		}
		if (name === "rm" && args.some((arg) => /^-[^-]*[rR]/.test(arg) || arg === "--recursive")) {
			const rootTarget = args.some((arg) => /^(?:\/(?:\*+)?$|\.{1,2}\/?$|~(?:\/|$)|\$\{?HOME\}?(?:\/|$))/.test(arg));
			add(DESTRUCTION_KIND.FILESYSTEM, rootTarget);
			const sequential = SEQUENTIAL_SEPARATORS.has(tokens[end]?.raw ?? "");
			const targets = leadingRemovals && sequential && cursor === 0 && head.raw === "rm" ? removalTargets(segment.slice(1)) : undefined;
			if (targets !== undefined) matches[matches.length - 1].removalTargets = targets;
			else leadingRemovals = false;
		} else if (segment.length > 0 || tokens[end]?.raw !== "\n") {
			// Only blank lines may sit between leading removals.
			leadingRemovals = false;
		}
		if (name === "find") {
			if (args.includes("-delete")) add(DESTRUCTION_KIND.FILESYSTEM);
			for (let execIndex = 0; execIndex < args.length; execIndex++) {
				if (!["-exec", "-execdir"].includes(args[execIndex])) continue;
				const invocation = segment.slice(cursor + execIndex + 2);
				const terminator = invocation.findIndex((arg) => arg.value === ";" || arg.value === "+");
				const nested = (terminator < 0 ? invocation : invocation.slice(0, terminator)).map((arg) => arg.raw).join(" ");
				matches.push(...recognizeDestructiveCommands(nested, depth + 1).map((match) => ({ ...match, triggerIndex: head.index })));
				if (terminator < 0) break;
				execIndex += terminator + 1;
			}
		}
		if (name === "git") {
			let index = 0;
			while (args[index]?.startsWith("-")) {
				const flag = args[index++];
				if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(flag)) index++;
			}
			const action = args[index];
			const flags = args.slice(index + 1);
			const force = flags.some((arg) => /^--force(?:-with-lease|=|$)/.test(arg) || /^-[^-]*f/.test(arg));
			const hard = (action === "reset" && flags.includes("--hard")) || (action === "clean" && force) || (action === "push" && force);
			const branchDelete = action === "branch" && (flags.some((arg) => /^-[^-]*D/.test(arg)) || (force && flags.some((arg) => arg === "--delete" || /^-[^-]*d/.test(arg))));
			if (hard || branchDelete || ["reset", "clean", "restore", "rebase"].includes(action) ||
				(action === "checkout" && (force || flags.includes("--"))) ||
				(action === "stash" && ["drop", "clear"].includes(flags[0]))) add(DESTRUCTION_KIND.GIT, hard);
		}
		previous = segment;
		previousSeparator = tokens[end]?.value ?? "";
		start = end + 1;
	}
	// Backtick substitutions run like `$(...)`, also inside double quotes.
	for (const { body, index } of backtickBodies(command)) {
		matches.push(...recognizeDestructiveCommands(body, depth + 1).map((match) => ({ ...match, triggerIndex: index })));
	}
	return matches;
}
