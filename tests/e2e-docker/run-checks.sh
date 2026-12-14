#!/usr/bin/env bash
# Offline verification for #3856 (child MCP tool expansion). Runs inside the
# image built from Dockerfile.test:
#
#   docker run --rm --network none gentle-pi-mcp-fix-test
#   docker run --rm --network none gentle-pi-mcp-fix-test bash tests/e2e-docker/run-checks.sh e2e   # one step
#
# Steps, in order, stopping at the first failure: types, focused, suite, e2e, red.
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$APP"
E2E="tests/e2e-docker/child-mcp-tools/run-e2e.mjs"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

header() { printf '\n########## %s ##########\n' "$1"; }

step_types() {
	node scripts/check-types.mjs
}

step_focused() {
	# The tests that cover the changed behavior; the full suite follows.
	GENTLE_PI_CONFIG_HOME="$SCRATCH/config-home" node --experimental-strip-types --test \
		tests/agents-runner.test.ts tests/agent-tool-overlay.test.ts tests/gentle-agents.test.ts
}

# The full suite. Two of its tests fail in this Debian image on the unmodified
# base commit too (mawk instead of gawk, git 2.39 without sha256 object support);
# they are listed by exact name in known-environmental-failures.txt. The step
# still runs every test and fails on any other failure or any other failed stage.
# Four concurrent test files make the 15 s child-process budgets of a few tests
# flaky in a container, so the suite runs two at a time here.
step_suite() {
	local log="$SCRATCH/suite.log" status=0
	GENTLE_SHELL_TEST_CONCURRENCY=2 node scripts/run-test-suite.mjs 2>&1 | tee "$log" || status=$?
	[ "$status" -eq 0 ] && return 0
	if ! grep -qx '1 stage(s) failed: unit-tests' "$log"; then
		echo "suite: a stage other than unit-tests failed" >&2
		return 1
	fi
	# Only a finished test run prints its totals; a crashed one must not pass on
	# the known failures it printed before dying.
	if ! grep -Eq '^(ℹ|#) tests [0-9]+$' "$log"; then
		echo "suite: the unit-test run did not finish (no totals line)" >&2
		return 1
	fi
	local failed unknown
	# Node 24 prints the spec reporter's "✖ failing tests:" summary; Node 22 without
	# a TTY prints TAP, where a failed top-level test is an unindented "not ok".
	# A test cancelled before it started has no "(…ms)" suffix, so the suffix is optional.
	failed="$({ sed -n '/^✖ failing tests:/,$p' "$log" | grep '^✖ ' | grep -vx '✖ failing tests:' | sed -E 's/^✖ //; s/ \([0-9.]+ms\)$//' || true
		sed -n 's/^not ok [0-9]* - \(.*\)$/\1/p' "$log"; } | sort -u)"
	unknown="$(comm -23 <(printf '%s\n' "$failed") <(grep -v '^#' tests/e2e-docker/known-environmental-failures.txt | sed '/^$/d' | sort -u))"
	if [ -z "$failed" ] || [ -n "$unknown" ]; then
		printf 'suite: failures not known to be environmental:\n%s\n' "${unknown:-<could not read failing test names>}" >&2
		return 1
	fi
	printf 'suite: only known environmental failures (also failing on the base commit):\n%s\n' "$failed"
}

step_e2e() {
	node --experimental-strip-types "$E2E"
}

# E4: the same E1 probe against the pre-fix base commit must FAIL (RED evidence).
step_red() {
	: "${BASE_COMMIT:?BASE_COMMIT is not set}"
	local base="$SCRATCH/base"
	git clone -q --no-checkout "$APP" "$base"
	git -C "$base" checkout -q "$BASE_COMMIT"
	ln -s "$APP/node_modules" "$base/node_modules"
	echo "base checkout: $(git -C "$base" rev-parse HEAD)"
	local output status=0
	output="$(node --experimental-strip-types "$E2E" --root "$base" --only E1 2>&1)" || status=$?
	printf '%s\n' "$output"
	if [ "$status" -eq 0 ]; then
		echo "E4 FAILED: E1 passed against the base commit, so it proves nothing about the fix" >&2
		return 1
	fi
	# Only the bug itself counts as RED: a harness fault (import error, no pi,
	# no TOOLDUMP line, timeout) also exits non-zero but proves nothing.
	if ! grep -qx 'FAIL E1: active contains mcp__fake__explore' <<<"$output"; then
		echo "E4 FAILED: E1 failed on the base commit for another reason than the dropped tool" >&2
		return 1
	fi
	echo "E4 RED as expected: E1 fails on base $BASE_COMMIT (exit $status)"
}

STEPS=(types focused suite e2e red)
if [ "$#" -gt 0 ]; then STEPS=("$@"); fi

for step in "${STEPS[@]}"; do
	header "step: $step"
	"step_$step"
done

header "summary"
echo "all steps passed: ${STEPS[*]}"
