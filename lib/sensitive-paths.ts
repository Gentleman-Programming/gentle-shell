// The one list of paths the sensitive-path policy denies. The tool guard
// (extensions/gentle-ai.ts) and the verifier preparer (scripts/prepare-verifier.mjs)
// both read it, so what the guard denies is never staged into verifier scratch.

// The list's env entry: it matches an env file (`.env.local`) and also a path
// under an `.env` directory (`.env/id_rsa`).
const ENV_PATH_PATTERN = /(^|\/)\.env(?:$|[./_-])/;
// An env template file name (gentle-shell#838): `.env` plus any number of
// `[._-]`-separated middle segments, ending in a template suffix as the last
// segment (`.env.example`, `.env.production.example`, `.env_sample`). The
// suffix must end the path, so `.env.example.local` and `.env.example/id_rsa`
// are not templates. Templates are meant to be shared, so matchesSensitivePathPattern
// exempts them when the env entry is the only pattern that matches: a template
// under `secrets/` or `.ssh/`, or a `.pem` file, stays denied. A suffix alone
// cannot prove a file holds no secrets; it is the shared-template convention
// this exception follows, and real or ambiguous names (`.env`, `.env.local`,
// `.env.testing`) stay denied.
const ENV_TEMPLATE_PATTERN = /(^|\/)\.env(?:[._-][^/._-]+)*[._-](?:example|sample|template|dist)$/;
// A template path is exempt only when it is a literal path: shell expansion,
// control characters (the guard's SHELL_SCRIPT_SYNTAX set minus whitespace,
// which may be quoted prose such as `add ./.env.example`), or glob syntax
// (`*`, `?`, `[...]`) mean the shell expands or interprets the word, so the
// exemption must not skip the guard's script check. Without this,
// `.env.$X.example` matches ENV_TEMPLATE_PATTERN and the guard's non-sensitive
// `continue` skips the script deny; `[s]ecrets/.env.example` also takes the
// template exemption while bash expands it to a `secrets/` path, skipping the
// reader deny (gentle-shell#838).
const ENV_TEMPLATE_SHELL_SYNTAX = /[;|&<>(){}$`'"\\*?\[\]]/;
// The last path component is an env file name: `.env`, `.env.local`, not `.env/id_rsa`.
const ENV_FILE_NAME = /(^|\/)\.env(?:[._-][^/]*)?$/;

/** A path under an `.ssh` directory, or that directory itself. */
export const SSH_DIRECTORY_PATTERN = /(^|\/)\.ssh(?:\/|$)/;

export const SENSITIVE_PATH_PATTERNS: RegExp[] = [
	SSH_DIRECTORY_PATTERN,
	/(^|\/)\.credentials(?:\/|$)/,
	/(^|\/)library\/keychains(?:\/|$)/,
	/(^|\/)\.aws\/credentials$/,
	/(^|\/)\.config\/gh\/hosts\.ya?ml$/,
	/(^|\/)secrets(?:\/|$)/,
	ENV_PATH_PATTERN,
	/(^|\/)\.(?:envrc|netrc)(?:$|\/)/,
	/(^|\/)auth\.json$/,
	/\.(?:pem|key|p12|pfx)$/,
];

/** Matches a path already normalized to lowercase with forward slashes. */
export function matchesSensitivePathPattern(normalized: string): boolean {
	if (!SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) return false;
	// Env templates (gentle-shell#838) are not sensitive when the env entry is
	// the only reason they match; every other pattern still wins.
	if (!ENV_TEMPLATE_SHELL_SYNTAX.test(normalized) &&
		ENV_TEMPLATE_PATTERN.test(normalized) &&
		!SENSITIVE_PATH_PATTERNS.some((pattern) => pattern !== ENV_PATH_PATTERN && pattern.test(normalized))) return false;
	return true;
}

/**
 * A path whose last component is an env file name and that no other pattern
 * denies: `.env.local`, not `.env.pem`, `~/.ssh/.env` or `.env/id_rsa`. Same input as matchesSensitivePathPattern.
 * The exclusion skips the env entry by identity: it must stay the one list entry named ENV_PATH_PATTERN.
 */
export function isEnvFilePath(normalized: string): boolean {
	return ENV_FILE_NAME.test(normalized) &&
		!SENSITIVE_PATH_PATTERNS.some((pattern) => pattern !== ENV_PATH_PATTERN && pattern.test(normalized));
}

/** A repository-relative path, normalized the way the guard normalizes it. */
export function isSensitiveRepositoryPath(path: string): boolean {
	return matchesSensitivePathPattern(path.trim().replace(/\\/g, "/").toLowerCase());
}
