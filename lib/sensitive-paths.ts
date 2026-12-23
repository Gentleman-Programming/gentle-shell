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
// are not templates. Templates are meant to be shared, so the agent tool guard
// (extensions/gentle-ai.ts) exempts them via isExemptEnvTemplatePath when the
// env entry is the only pattern that matches: a template under `secrets/` or
// `.ssh/`, or a `.pem` file, stays denied. The shared matcher below stays
// strict (no exemption): the verifier preparer and the native-review intake
// are different audiences, so their name checks must not inherit the agent
// tool exception — a template under an `.env` directory, a staged or mirrored
// template subtree, and a template sent as reviewer context all stay denied
// (gentle-shell#3917 CodeRabbit Architecture findings). A suffix alone cannot
// prove a file holds no secrets; it is the shared-template convention this
// exception follows, and real or ambiguous names (`.env`, `.env.local`,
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
const ENV_TEMPLATE_SHELL_SYNTAX = /(?:[\x00-\x1f\x7f]|[;|&<>(){}$`'"\\*?\[\]])/;
// An env-named ancestor segment (`.env`, `.env.local`) keeps its own denial:
// a template leaf under an env directory is not an ordinary shared template.
const ENV_ANCESTOR_SEGMENT = /^\.env(?:$|[._-])/;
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
	// LAN intercom (#3664): the linked peers' bearer tokens, the credentials this machine
	// issued, and the temporary files each is written through.
	/(^|\/)intercom-peers\.json(?:\.[^/]*\.tmp)?$/,
	/(^|\/)intercom\/devices\.json(?:\.[^/]*\.tmp)?$/,
	/\.(?:pem|key|p12|pfx)$/,
];

/** Matches a path already normalized to lowercase with forward slashes. Strict on purpose: env templates match here; only the agent tool guard exempts them (see isExemptEnvTemplatePath). */
export function matchesSensitivePathPattern(normalized: string): boolean {
	return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * A literal env template leaf the agent tools may touch (gentle-shell#838):
 * the template suffix ends the path, no shell syntax or non-space whitespace
 * or control character rides along (a quoted multiline script word ending in
 * a template path keeps its line breaks and must still reach the guard's
 * script deny), no ancestor segment is itself an env path, and the env entry
 * is the only pattern that matches. Same input as matchesSensitivePathPattern.
 */
export function isExemptEnvTemplatePath(normalized: string): boolean {
	if (ENV_TEMPLATE_SHELL_SYNTAX.test(normalized) || !ENV_TEMPLATE_PATTERN.test(normalized)) return false;
	const segments = normalized.split("/");
	// A `..` segment is never exempted (CR thread 4966335242, CWE-61): the
	// lexical collapse can land on a harmless sibling while the filesystem,
	// following a symlinked component first, reaches a sensitive directory.
	if (segments.includes("..")) return false;
	if (segments.slice(0, -1).some((segment) => ENV_ANCESTOR_SEGMENT.test(segment))) return false;
	return !SENSITIVE_PATH_PATTERNS.some((pattern) => pattern !== ENV_PATH_PATTERN && pattern.test(normalized));
}

/**
 * Pure target seam for the template exemption (CR thread 4962863331): the
 * lexical template name is not enough — `.env.example` may be a symlink to
 * `.env`. The exemption survives only when the caller-resolved target is
 * itself not sensitive, or is an exempt template. An unresolved target
 * (`undefined`) fails closed. Both inputs are normalized the way
 * matchesSensitivePathPattern takes them.
 */
export function isEnvTemplateExemptionSafeForTarget(normalized: string, resolvedNormalized: string | undefined): boolean {
	if (resolvedNormalized === undefined || !isExemptEnvTemplatePath(normalized)) return false;
	return !matchesSensitivePathPattern(resolvedNormalized) || isExemptEnvTemplatePath(resolvedNormalized);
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
