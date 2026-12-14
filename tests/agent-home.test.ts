import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundledGentlePiAgentHome, gentlePiConfigHome, resolveGentlePiAgentHome } from "../lib/agent-home.ts";
import { setBundledInstallForTesting } from "../lib/gentle-shell-bundled.ts";

// The two Pi homes: `~/.pi/agent` holds Pi's own agent definitions and
// `~/.pi/gentle-ai` holds everything the Gentle AI commands own. Both are resolved
// once and shared, because the launch-time profile pin resolver reads the same
// profiles store the `/gentle:profiles` panel writes: two spellings of the override
// would silently read two different stores.

function isolatedHome(t: test.TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "gentle-pi-config-home-"));
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	const previousShellConfigHome = process.env.GENTLE_SHELL_CONFIG_HOME;
	// Clear both config overrides as well as isolating both OS homes.
	delete process.env.GENTLE_PI_CONFIG_HOME;
	delete process.env.GENTLE_SHELL_CONFIG_HOME;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		if (previousShellConfigHome === undefined) delete process.env.GENTLE_SHELL_CONFIG_HOME;
		else process.env.GENTLE_SHELL_CONFIG_HOME = previousShellConfigHome;
		rmSync(home, { recursive: true, force: true });
	});
	return home;
}

test("gentlePiConfigHome honours GENTLE_PI_CONFIG_HOME and otherwise falls back to ~/.pi/gentle-ai", (t) => {
	const home = isolatedHome(t);
	assert.equal(gentlePiConfigHome({ GENTLE_PI_CONFIG_HOME: "/custom/gentle-ai" }), "/custom/gentle-ai");
	assert.equal(gentlePiConfigHome({ GENTLE_PI_CONFIG_HOME: "" }), join(homedir(), ".pi", "gentle-ai"));
	assert.equal(gentlePiConfigHome({}), join(homedir(), ".pi", "gentle-ai"));
	assert.equal(gentlePiConfigHome(), join(homedir(), ".pi", "gentle-ai"));
	assert.equal(
		join(gentlePiConfigHome(), "profiles.json"),
		join(home, ".pi", "gentle-ai", "profiles.json"),
		"the store path is derived from the config home, not from the agent home",
	);
});

test("the isolated home restores defined and undefined config overrides", async (t) => {
	const previous = {
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		GENTLE_PI_CONFIG_HOME: process.env.GENTLE_PI_CONFIG_HOME,
		GENTLE_SHELL_CONFIG_HOME: process.env.GENTLE_SHELL_CONFIG_HOME,
	};
	const config = join(tmpdir(), "synthetic-inherited-config");
	const marker = join(tmpdir(), "synthetic-inherited-marker");
	try {
		for (const [pi, shell] of [[undefined, undefined], [config, marker], [undefined, marker], [config, undefined]]) {
			if (pi === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
			else process.env.GENTLE_PI_CONFIG_HOME = pi;
			if (shell === undefined) delete process.env.GENTLE_SHELL_CONFIG_HOME;
			else process.env.GENTLE_SHELL_CONFIG_HOME = shell;
			await t.test(`inherited pi ${pi === undefined ? "unset" : "set"}, shell ${shell === undefined ? "unset" : "set"}`, (child) => {
				const home = isolatedHome(child);
				assert.equal(process.env.GENTLE_PI_CONFIG_HOME, undefined);
				assert.equal(process.env.GENTLE_SHELL_CONFIG_HOME, undefined);
				assert.equal(gentlePiConfigHome(), join(home, ".pi", "gentle-ai"));
			});
			assert.equal(process.env.GENTLE_PI_CONFIG_HOME, pi);
			assert.equal(process.env.GENTLE_SHELL_CONFIG_HOME, shell);
			assert.equal(process.env.HOME, previous.HOME);
			assert.equal(process.env.USERPROFILE, previous.USERPROFILE);
		}
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("the config home ignores the Pi agent-home overrides", (t) => {
	const home = isolatedHome(t);
	// PI_CODING_AGENT_DIR and GENTLE_PI_AGENT_HOME move Pi's agent directory only.
	// Reusing that resolver here would point the profiles store at the agent home.
	assert.equal(
		gentlePiConfigHome({ PI_CODING_AGENT_DIR: "/pi/agent", GENTLE_PI_AGENT_HOME: "/gentle/agent" }),
		join(home, ".pi", "gentle-ai"),
	);
});

// S9: a bundled Gentle Shell keeps gentle-pi's config inside its prefix. It is
// derived from this package's bundled install and the launcher's
// GENTLE_SHELL_PREFIX, never exported (Gentle AI 4.0.0 reads
// GENTLE_PI_CONFIG_HOME as a parent folder). The testing overlay stands in for
// this package running from that install.
function bundledInstall(t: test.TestContext): string {
	const prefix = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-bundled-config-")));
	setBundledInstallForTesting({ root: prefix });
	t.after(() => {
		setBundledInstallForTesting(undefined);
		rmSync(prefix, { recursive: true, force: true });
	});
	return prefix;
}

// #3771: outside a bundled install, an explicitly host-set agent home is the
// home bundled-only consumers (pi-pretty, prompt history) must follow instead
// of writing under $HOME. Precedence mirrors the launcher/resolver:
// GENTLE_PI_AGENT_HOME, then PI_CODING_AGENT_DIR, empty counts as unset.
test("an explicitly host-set agent home resolves outside a bundled install (#3771)", (t) => {
	isolatedHome(t);
	// Neither set and not bundled: undefined, unchanged.
	assert.equal(bundledGentlePiAgentHome({}), undefined);
	assert.equal(bundledGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "", PI_CODING_AGENT_DIR: "" }), undefined);
	assert.equal(bundledGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "/host/agent" }), "/host/agent");
	assert.equal(bundledGentlePiAgentHome({ PI_CODING_AGENT_DIR: "/pi/agent" }), "/pi/agent");
	assert.equal(bundledGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "", PI_CODING_AGENT_DIR: "/pi/agent" }), "/pi/agent");
	// Both set: GENTLE_PI_AGENT_HOME wins, as in resolveGentlePiAgentHome.
	assert.equal(bundledGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "/host/agent", PI_CODING_AGENT_DIR: "/pi/agent" }), "/host/agent");
});

// A host may spell its agent home with a leading tilde, as Pi itself
// accepts; the shared resolver must expand it against the OS home before
// any consumer joins it, or paths land under <cwd>/~/... (#3910).
test("a tilde host-set agent home expands under the OS home (#3910)", (t) => {
	const home = isolatedHome(t);
	assert.equal(resolveGentlePiAgentHome({ PI_CODING_AGENT_DIR: "~/custom-agent" }), join(home, "custom-agent"));
	assert.equal(resolveGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "~/custom-agent" }), join(home, "custom-agent"));
	assert.equal(resolveGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "~" }), home);
	assert.equal(bundledGentlePiAgentHome({ PI_CODING_AGENT_DIR: "~/custom-agent" }), join(home, "custom-agent"));
	assert.equal(bundledGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "~/custom-agent" }), join(home, "custom-agent"));
	// GENTLE_PI_AGENT_HOME still wins, tilde or not.
	assert.equal(resolveGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "~/host-agent", PI_CODING_AGENT_DIR: "~/pi-agent" }), join(home, "host-agent"));
	// Only a bare ~ or ~/... expands (the semantics resolveAgentHomeDirectory
	// already uses); a ~user form stays literal rather than inventing a lookup.
	assert.equal(resolveGentlePiAgentHome({ PI_CODING_AGENT_DIR: "~other/custom-agent" }), "~other/custom-agent");
	// An injected homeDir (resolveAgentHomeDirectory's caller home) is the
	// tilde base and the unset fallback, keeping synthetic homes isolated.
	assert.equal(resolveGentlePiAgentHome({ PI_CODING_AGENT_DIR: "~/custom-agent" }, "/injected/home"), join("/injected/home", "custom-agent"));
	assert.equal(resolveGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "~" }, "/injected/home"), "/injected/home");
	assert.equal(resolveGentlePiAgentHome({}, "/injected/home"), join("/injected/home", ".pi", "agent"));
});

test("in a bundled install the agent home keeps the launcher precedence (#3771)", (t) => {
	isolatedHome(t);
	const prefix = bundledInstall(t);
	const base = { GENTLE_SHELL_PREFIX: prefix };
	assert.equal(bundledGentlePiAgentHome({ ...base, GENTLE_PI_AGENT_HOME: "/host/agent", PI_CODING_AGENT_DIR: "/pi/agent" }), "/host/agent");
	assert.equal(bundledGentlePiAgentHome({ ...base, PI_CODING_AGENT_DIR: "/pi/agent" }), "/pi/agent");
	// Bundled with neither set: the ~/.pi/agent fallback, unchanged.
	assert.equal(bundledGentlePiAgentHome(base), join(homedir(), ".pi", "agent"));
});

test("a bundled install derives the config home inside its prefix and the agent home from Pi's", (t) => {
	isolatedHome(t);
	const prefix = bundledInstall(t);
	const env = { GENTLE_SHELL_PREFIX: prefix, GENTLE_PI_CONFIG_HOME: "/home/ana/.pi/gentle-ai", PI_CODING_AGENT_DIR: "/agent" };
	assert.equal(gentlePiConfigHome(env), join(prefix, "config", "gentle-ai"));
	assert.equal(bundledGentlePiAgentHome(env), "/agent");
	// Another prefix, or none, is not this install: the config home stays as
	// before, but an explicitly host-set agent home still resolves there (#3771).
	for (const other of [{ GENTLE_PI_CONFIG_HOME: "/custom" }, { GENTLE_SHELL_PREFIX: join(prefix, "other"), GENTLE_PI_CONFIG_HOME: "/custom" }]) {
		assert.equal(gentlePiConfigHome(other), "/custom");
		assert.equal(bundledGentlePiAgentHome({ ...other, PI_CODING_AGENT_DIR: "/agent" }), "/agent");
	}
	assert.equal(gentlePiConfigHome({ GENTLE_PI_CONFIG_HOME: "" }), join(homedir(), ".pi", "gentle-ai"));
});
