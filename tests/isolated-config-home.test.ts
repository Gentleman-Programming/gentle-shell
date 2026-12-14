import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import test from "node:test";
import { isolateProcessConfigHome } from "./isolated-config-home.ts";

// The isolation helper always gives the file its own empty config home, even
// when one is inherited (a shared runner directory) or set empty, and puts the
// original value back (or removes the variable) when the file ends.
for (const inherited of ["/inherited/config-home", "", undefined]) {
	test(`isolateProcessConfigHome replaces ${inherited === undefined ? "an unset" : JSON.stringify(inherited)} config home and restores it`, (t) => {
		const previous = process.env.GENTLE_PI_CONFIG_HOME;
		t.after(() => {
			if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
			else process.env.GENTLE_PI_CONFIG_HOME = previous;
		});
		if (inherited === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = inherited;
		const cleanups: Array<() => void> = [];
		isolateProcessConfigHome((cleanup) => cleanups.push(cleanup));
		const home = process.env.GENTLE_PI_CONFIG_HOME;
		assert.ok(home && home !== inherited, "a scratch config home is allocated");
		assert.deepEqual(readdirSync(home), []);
		assert.equal(cleanups.length, 1);
		cleanups[0]!();
		assert.equal(process.env.GENTLE_PI_CONFIG_HOME, inherited);
		assert.equal(Object.hasOwn(process.env, "GENTLE_PI_CONFIG_HOME"), inherited !== undefined);
		assert.equal(existsSync(home), false, "the scratch config home is removed");
	});
}
