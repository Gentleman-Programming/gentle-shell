import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const normalize = (text: string) => text.replace(/\r\n/g, "\n");
const bootstrap = normalize(readFileSync(new URL("tests/installer-windows-bootstrap.test.ts", root), "utf8"));
const workflow = normalize(readFileSync(new URL(".github/workflows/ci.yml", root), "utf8"));

const networkTestNames = [
	"native Windows: the pinned Go downloads from go.dev, verifies and runs",
	"native Windows: the Gentle AI source build succeeds from a package root deeper than 200 characters",
];

function job(id: string): string {
	const body = workflow.split(/^(?=  [\w-]+:\n)/m).find((part) => part.startsWith(`  ${id}:\n`));
	assert.ok(body, `ci.yml defines the job ${id}`);
	return body;
}

function step(jobBody: string, name: string): string {
	const stepBody = jobBody.split(/^(?=      - )/m).slice(1).find((part) => part.startsWith(`      - name: ${name}\n`));
	assert.ok(stepBody, `job defines the step "${name}"`);
	return stepBody;
}

test("the installer network opt-in is the literal env === \"1\", so unset skips", () => {
	assert.match(bootstrap, /^const installerNetworkTestsOptIn = process\.env\.GENTLE_INSTALLER_NETWORK_TESTS === "1";$/m,
		"the opt-in constant equals env === \"1\"");
});

test("only the two Go network tests in the Windows bootstrap suite carry the opt-in skip", () => {
	const gated = bootstrap.split("\n").flatMap((line) => {
		const name = /^\s*test\("([^"]+)"/.exec(line)?.[1];
		return name && line.includes("installerNetworkTestsOptIn") ? [name] : [];
	});
	assert.deepEqual([...gated].sort(), [...networkTestNames].sort(), "only the network tests are gated");
	for (const name of networkTestNames) {
		const declaration = bootstrap.split("\n").find((line) => line.startsWith(`test("${name}"`));
		assert.ok(declaration, `${name} is declared at top level`);
		assert.match(declaration, /\{ skip: [^}]*installerNetworkTestsOptIn/, `${name} carries the opt-in skip expression`);
	}
});

test("CI opts into the network tests once, on the installer job's suite step and not on macOS", () => {
	assert.equal((workflow.match(/GENTLE_INSTALLER_NETWORK_TESTS/g) ?? []).length, 1,
		"the opt-in variable appears exactly once in the workflow");
	const installerStep = step(job("installer"), "Run installer suites");
	assert.match(installerStep, /^        env:\n          GENTLE_INSTALLER_NETWORK_TESTS: "1"$/m,
		"the installer suite step's env sets the opt-in to \"1\"");
	assert.match(installerStep, /\$\{\{ env\.INSTALLER_TESTS \}\}/, "the env belongs to the installer suites step");
	const macosStep = step(job("session-transport-macos"), "Run installer suites");
	assert.doesNotMatch(macosStep, /GENTLE_INSTALLER_NETWORK_TESTS/, "the macOS installer step does not opt in");
});
