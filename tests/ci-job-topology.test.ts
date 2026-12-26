import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const workflow = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8").replace(/\r\n/g, "\n");

function job(id: string): string {
	const body = workflow.split(/^(?=  [\w-]+:\n)/m).find((part) => part.startsWith(`  ${id}:\n`));
	assert.ok(body, `ci.yml defines the job ${id}`);
	return body;
}

/** The `if:` of every step of a job whose text contains `command`. */
function stepConditions(body: string, command: string): (string | undefined)[] {
	return body.split(/^(?=      - )/m).slice(1).filter((step) => step.includes(command))
		.map((step) => /^        if: (.+)$/m.exec(step)?.[1]);
}

// A required check whose work was split is green only when its parts all succeeded:
// GitHub treats a skipped required job as passing, so the gate must always run.
function assertGate(id: string, parts: string) {
	const gate = job(id);
	assert.doesNotMatch(gate, /^    name:/m, "the required check keeps the job id as its name");
	assert.match(gate, /^    if: always\(\)$/m);
	assert.match(gate, new RegExp(`^    needs: ${parts}$`, "m"), "the gate depends on its parts and on nothing unchecked");
	assert.doesNotMatch(gate, /uses:|continue-on-error/);
	assert.doesNotMatch(gate, /^ {6,}(?:- )?(?:if|shell):/m, "nothing can skip or replace the gate step");
	assert.doesNotMatch(job(parts), /^ {8}(?:exclude|include):/m, "no part is excluded from the matrix");
	assert.doesNotMatch(job(parts), /continue-on-error/, "a failing part must not report success");
	assert.match(job(parts), /^      fail-fast: false$/m, "one failing part does not hide the result of the other");
	const run = /^        run: (.+)$/m.exec(gate)?.[1];
	const result = `\${{ needs.${parts}.result }}`;
	assert.ok(run?.includes(result), "the gate reads the result of its parts");
	for (const [value, status] of [["success", 0], ["failure", 1], ["cancelled", 1], ["skipped", 1], ["", 1]] as const) {
		const gateRun = spawnSync("bash", ["-e", "-c", run.replaceAll(result, value)]);
		assert.equal(gateRun.status, status, `parts result "${value}"${gateRun.error ? `: ${gateRun.error.message}` : ""}`);
	}
}

test("verify gates two test shards that run every other check once", () => {
	assertGate("verify", "verify-shards");
	const shards = job("verify-shards");
	assert.match(shards, /^        shard: \[1, 2\]$/m);
	assert.match(shards, /run: pnpm test --shard=\$\{\{ matrix\.shard \}\}\/2\n        env:\n          GENTLE_PI_REQUIRE_NATIVE_BINARY: "1"\n/);
	assert.deepEqual(stepConditions(shards, "pnpm test "), [undefined], "both shards run their tests");
	for (const command of ["pnpm run typecheck", "pnpm run check:runtime-modules", "node scripts/verify-package-files.mjs", "pnpm run test:packed-package"]) {
		const conditions = stepConditions(shards, command);
		assert.equal(conditions.length, 1, command);
		assert.match(conditions[0] ?? "", /^matrix\.shard == [12]$/, `${command} runs in exactly one shard`);
	}
});

test("review-repository-windows gates two Windows parts that run every suite once", () => {
	assertGate("review-repository-windows", "review-repository-windows-parts");
	const parts = job("review-repository-windows-parts");
	assert.match(parts, /^    runs-on: windows-latest$/m);
	assert.match(parts, /^        part: \[authority, recovery\]$/m);
	const suites = {
		authority: ["review-repository", "windows-inventory", "review-candidate-view", "review-candidate-windows-boundary", "review-candidate-windows-probe", "native-review-consent"],
		recovery: ["verifier-preparation", "review-controller-native-recovery"],
	};
	for (const [part, names] of Object.entries(suites)) {
		for (const name of names) assert.deepEqual(stepConditions(parts, `tests/${name}.test.ts`), [`matrix.part == '${part}'`], name);
	}
});

test("agent runtime runs on Windows only, because pnpm test selects its suites on Ubuntu", () => {
	const runtime = job("agent-runtime");
	assert.match(runtime, /^    name: agent runtime \(\$\{\{ matrix\.os \}\}\)$/m);
	assert.match(runtime, /^        os: \[windows-latest\]$/m);
	const suites = /AGENT_RUNTIME_TESTS: >-\n((?: {4}.+\n)+)/.exec(workflow)?.[1].trim().split(/\s+/) ?? [];
	assert.ok(suites.length > 0);
	for (const suite of suites) {
		assert.match(suite, /^tests\/[^/]+\.test\.ts$/, `${suite} matches the glob of pnpm test`);
		assert.ok(existsSync(new URL(suite, root)), suite);
	}
});
