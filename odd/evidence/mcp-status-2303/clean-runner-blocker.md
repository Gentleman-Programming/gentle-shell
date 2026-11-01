# Clean-runner preparation blocked

No source code was changed. The clean container exists, but snapshot copy, prerequisites and every targeted group remain **not run**.

## Exact safety result

> Gentle AI safety policy blocked a destructive shell command. Ask the user for an explicit safer plan.

This was a hard command denial, not a supported consent menu. No provider choice labels, answer tokens or override mechanism were supplied. The child parent-query result was `parent query timed out`. Read-only context retrieval recovered this evidence; no command was retried, rewritten or executed for that retrieval.

The rejected atomic shell request combined a Docker snapshot copy and container prerequisite installation, followed by recursive `chown -R node:node /src /evidence /t /home/node`. The policy did not identify which component triggered it; no cause is inferred from the command shape.

## Existing container evidence

- Name: `pi-2303-clean-4rcaia`
- ID: `a429ddb194960f4b4b7b4a723d44ba1f59a6cc5ed2b6c75565f07353290cd20d`
- Image: official `node:22-trixie`, digest `sha256:ead00acb9f552752e0fe17a428d692094ab5f9e021e7bb97202fa7b0cd702a04`
- Create/start/inspect: exit 0. Snapshot checksum: OK, exit 0.
- Mounts/binds/published ports/extra capabilities: none; not privileged; no host namespaces; bridge network.
- Image declares Node 22.23.4; actual runtime execution and source-tree comparison were not reached.
- Every client call used env-i, owned Docker HOME/config and explicit `unix:///var/run/docker.sock`; no ambient context or credentials were inspected.

Chord, Bun/Node lifetime controls, footer and all six env files were not run in the container. No full-suite success or approval exists. Container and scratch are retained for the explicit decision; no cleanup occurred after denial.

## Independent exit-hook control

Previously authorized job11 completed without native source edits. A diagnostic copy used synchronous exit output and an exit-hook marker:

- Node: exit 0, empty stderr, marker written, result and exit JSON.
- Bun 1.3.13: exit 0, empty stderr, marker absent, result JSON only.

This falsifies a buffering-only explanation and does not justify replacing the real fixture's console call. No assertion or fixture was changed.

## Safer plan proposed, not executed

Retain this isolated container and all safety policies. Install documented prerequisites only inside it as a separate bounded action. Create source/evidence/cache directories as the existing `node` user beneath `/home/node`, and unpack the public snapshot there as that user with `--no-same-owner`. Do not use recursive ownership/permission changes, host mounts, host-global installations or privilege/security overrides. Then run only the already named targeted checks; full-suite execution remains a later evidence-based step.

This is a new narrower preparation plan requiring the explicit human decision requested by the policy—not permission to override the denial. Any subsequent denial must stop again.
