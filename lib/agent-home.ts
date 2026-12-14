import { homedir } from "node:os";
import { join } from "node:path";
import { resolveGentlePiConfigHome, runningBundledPrefix } from "./gentle-shell-bundled.ts";

export { GENTLE_SHELL_CONFIG_HOME_ENV } from "./gentle-shell-bundled.ts";

// Expand a leading tilde the way Pi and resolveAgentHomeDirectory do: a bare
// `~` is the OS home and `~/...` (on Windows also `~\...`) hangs under it.
// A `~user` form is not a lookup we invent, so it stays literal. Without this
// a host-set `~/custom-agent` would be joined verbatim by consumers and land
// under <cwd>/~/custom-agent instead of the home directory.
function expandAgentHomeTilde(value: string, homeDir: string): string {
	if (value === "~") return homeDir;
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return join(homeDir, value.slice(2));
	}
	return value;
}

// Pi Subagents resolves its global directory as `PI_CODING_AGENT_DIR || ~/.pi/agent`,
// so an empty value must fall through here too or the two homes diverge again.
// `homeDir` defaults to the OS home; resolveAgentHomeDirectory passes its
// caller's home so an injected home stays isolated in tests and hosts that
// resolve against a home other than the process one.
export function resolveGentlePiAgentHome(env: NodeJS.ProcessEnv = process.env, homeDir: string = homedir()): string {
	return expandAgentHomeTilde(env.GENTLE_PI_AGENT_HOME || env.PI_CODING_AGENT_DIR || join(homeDir, ".pi", "agent"), homeDir);
}

// The Gentle AI config directory outside `~/.pi/agent`: everything the extension
// commands own lives here. It is defined once because the launch-time profile pin
// resolver reads the same profiles store the `/gentle:profiles` panel writes, and
// two spellings of the override would silently read two different stores.
// A bundled Gentle Shell keeps it inside its prefix (S9, bundledGentlePiConfigHome),
// the standalone launcher's isolated home next to its agent dir (#2201). The rule
// itself lives in resolveGentlePiConfigHome, a generated runtime module, so the
// launcher and the Gentle AI process environment share it too.
export function gentlePiConfigHome(env: NodeJS.ProcessEnv = process.env): string {
	return resolveGentlePiConfigHome(env, homedir());
}

// The agent home Pi runs with, in a bundled Gentle Shell (S9) or when a host
// sets one explicitly (#3771): there the extensions that otherwise write under
// ~/.pi/agent keep their files in it. Undefined elsewhere, where they keep
// their existing locations. Precedence is the resolver's own: GENTLE_PI_AGENT_HOME
// before PI_CODING_AGENT_DIR, empty values count as unset.
export function bundledGentlePiAgentHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const explicit = env.GENTLE_PI_AGENT_HOME || env.PI_CODING_AGENT_DIR;
	return runningBundledPrefix(env) === undefined && !explicit ? undefined : resolveGentlePiAgentHome(env);
}
