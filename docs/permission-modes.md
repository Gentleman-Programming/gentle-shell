# Choose how permission questions are handled

Use **Normal**, **Auto**, **YOLO**, or **Super Yolo** for the current primary session. Optionally save any of them as the user-global default for future sessions. These modes do not redesign Gentle Shell delegation, expand the task you authorized, or replace independent safety and consent. One always-on exception: reading outside the session worktree needs no permission question in any mode (see below); secrets, sensitive paths, unrelated personal files and explicit user prohibitions still apply.

## File tools outside the session worktree

`write` and `edit` ask before using a target outside the session's Git worktree (or session directory outside Git) and its registered same-clone worktrees. The dialog names the resolved, absolute target. A yes grants access to that exact target for the rest of the live session and in the subagents it launches afterwards, not what is under it or beside it. `read`, `grep`, `find`, and `ls` never ask for an outside target, in any mode, in the primary session and in every subagent (in-process or child process, `task` or `background`). An approval given inside a subagent stays in that subagent. A repository you approved for `subagent_run.repository_root` is open to every tool, writes included, in the subagents the session launches afterwards. A session never takes these approvals from its environment unless it is a launched subagent. Without an interactive UI, an ungranted outside write is blocked.

A subagent's question about writing an outside target reaches you as a dialog when the launching session has an interactive UI, in `task` and `background` mode alike; the subagent waits for your answer while the orchestrator keeps working. When no human can answer (the launching session has no UI), the subagent is refused at once with a reason that says so: approve the path in the launching session first, or launch the subagent with access to it. A "no" from you still reads "blocked the path access because it was not confirmed."

The OS temp directory (session `TMPDIR`, `/tmp`, or `/var/tmp`) does not need this consent. Sensitive paths still deny first, for reads too. In Auto, a confirmed access still goes through the classifier. Super Yolo waives these prompts, also in the subagents of a Super Yolo session; it does not override hard denials.

This is a consent check, not a filesystem sandbox. It does not inspect every file inside a search target, and it does not cover `bash` or custom tools.

## Tool context in Auto

For each pending tool, Auto can include the effective registry's name, description and argument schema as **untrusted descriptive evidence**. The same mechanism applies to ordinary tools and plugins; no tool name or description grants permission. These definitions are not added to the reviewer's callable tools, and embedded instructions cannot replace the live user request or restrictions.

The snapshot is limited to 8 KiB, 512 JSON nodes and 12 levels of nesting. It omits metadata whole if it is missing, malformed, contains detectable credential material, or would crowd out the live request/action. Accessors and custom serializers are not invoked; non-JSON symbol and non-enumerable annotations are excluded. This does not change the protection of secrets in actual action arguments. A changed projected definition revokes a pending verdict. When metadata is unavailable, the existing classifier path remains active without inventing tool semantics or an automatic allow.

Definitions describe intended behavior; they do not prove implementation safety. This context improvement does not by itself explain timeouts or unsupported reviewer tool calls. Deterministic tests verify projection, bounds and admission behavior, not a live model's interpretation.

## Long sessions in Auto

Auto sends the classifier your live messages from this session, up to 24 KB. Beyond that it no longer blocks every action. It always keeps your **first** message (the task) and your **latest** message, fills the rest with the most recent messages, and shortens any message over 6 KB in the middle with a `[N bytes omitted by host]` marker. Sizes are measured as the classifier receives them (JSON-escaped), with room reserved for the omission note. The classifier is told how many earlier messages were left out; that extra policy is sent only when something was omitted.

A restriction stated only in an omitted message, or in the shortened middle of a long message, no longer reaches the classifier. A very large action can still exceed the classifier input budget on its own. Silence is not permission, so the classifier still requires clear authorization in the kept messages for destructive, irreversible, external or out-of-scope actions. Restate any restriction that must hold for the whole session. No extra model call is made, and history held in memory still resets on reload.

## Task-linked project memory

Auto still classifies every memory call. It can treat a non-sensitive Engram finding or session summary as auxiliary work within the live authorized task, rather than requiring a separate request for each save. Explicit no-save/no-persistence restrictions always win; this does not permit secrets, deletion, maintenance, personal/global or cross-project writes, or unrelated `topic_key` overwrites.

This contextual treatment requires live host evidence, not a tool name or an assistant claim:

- The effective `mem_current_project` and write registrations must come from the same native `npm:gentle-engram` package source. MCP adapters, namesakes, ambiguous effective registry entries and unavailable provenance do not qualify. Pi resolves duplicate tool names before exposing this registry; the check follows the effective winning registration, not historical registrations.
- An already-authorized `mem_current_project({cwd})` must complete successfully in this session with exactly the current workspace cwd, a nonempty canonical project, `git_remote` or `dir_basename` resolution, and no ambiguity, alternatives or warning/error fields.
- The subsequent native `mem_save` or `mem_session_summary` must explicitly supply that same `cwd` and `project`; saves must use project scope (or its default). Self-asserted project names alone do not qualify.

The evidence is never restored from transcript text. Session/workspace replacement, permission-mode cancellation, removed branch anchors, provider changes or an unsuccessful new resolution invalidate its applicability. No extra resolution call is launched automatically by the admission layer. Without this evidence, calls remain on ordinary contextual classification; they are not automatically allowed or denied by this adapter. Fixture tests prove these boundaries and plumbing, not a live model's interpretation of the policy.

## Quick path

```text
/gentle:mode auto
/gentle:mode status
```

To start future sessions in Auto, save the default separately:

```text
/gentle:mode default auto
```

Changing the default does **not** change the current session. To return this session and future sessions to Normal, run both:

```text
/gentle:mode normal
/gentle:mode default normal
```

| Mode | Behavior |
| --- | --- |
| **Normal** | Existing permission behavior; the default when no valid global preference exists. Guarded-command confirmations offer scoped choices: **Allow once**, **Allow for this session** (remembers the guarded identity until the session ends) and **Always allow <family>** (persists `guardedCommands[key]="allow"` for non-push guards, or a push-variant entry in the user-level `runtime-guardrails.json`), besides **Deny**. Recognized data-loss commands never offer Always allow; hosts without a select dialog keep the plain yes/no confirm. |
| **Auto** | A separate reviewer using the current session model checks eligible actions against live user intent before execution. In-project reads run without the classifier; other local actions are classified, and locality does not exempt them from explicit restrictions. |
| **YOLO** | Standing permission for ordinary already-authorized work and delivery; no Auto classifier. Destructive and independent consent boundaries remain, except recursive removal of the session's own [temp scratch](yolo-mode.md#temp-scratch-removal). Destructive confirmations apply only to commands the session actually runs: destructive text quoted from issues, files or docs is not an execution. Reading and listing non-sensitive material outside the workspace (the agent's own skills, docs, configuration) needs no permission question; sensitive-path and private-credential blocks still win. [Full YOLO details](yolo-mode.md). |
| **Super Yolo** | No permission prompts at all, including data-loss confirmations and configured guardrail actions. The only remaining line is the sensitive-path guard: the `read`, `grep`, `find`, `ls`, `write` and `edit` tools refuse `.env`, `.ssh`, keychains, `*.pem/*.key/*.p12/*.pfx`, `auth.json`, `secrets/` and cloud credential files. A shell command is judged as a whole line: such a path in it is blocked when the line contains a command that shows, copies, sends, opens, deletes or prints the environment (`cat`, `cp`, `scp`, `curl`, `git`, `rm`, `printenv`, `xargs` and similar), `cd`/`pushd`, `.`/`source` (env files excepted), or, for a path under `.ssh`, a program that creates files there (`install`, `touch`, `mkdir`, `ssh-keygen`, `ssh-copy-id`); also when the path is a script rather than a path (`bash -c "…"`), the first word of a command, or a redirection target. Any other command may hand a secret file to a program (`docker compose --env-file .env.local`, `ssh -i key`), but a line mixing a secret file and a reader is blocked as a whole. `printenv` and `env` are blocked, but `export -p`, `declare`, `set` and `echo "$VAR"` after sourcing an env file are not. Other limits: the guard does not see unlisted programs that print or send a file, writes into `.ssh` through `docker run -v` or an unlisted program, readers assembled at run time, interpreters given a key as an argument, or program output. Code-level catastrophic denies (`rm -rf /`, `--no-preserve-root`, `git reset --hard`, forced clean, force push) also remain. Subagents of a session in Super Yolo ask no permission questions either (a child process takes the mode at launch; an in-process subagent follows the session's current mode): no outside-worktree writes or guarded-command confirmations. The sensitive-path guard, the execution-surface and delivered-test guards, and a child's block on recognized destructive commands still apply to them. Otherwise subagents keep the ordinary questions. |

## Commands and menu

| Command | Effect |
| --- | --- |
| `/gentle:mode normal`, `auto`, `yolo`, or `super-yolo` | Select exactly one mode for the current interactive primary session. |
| `/gentle:mode status` or `/gentle:mode` | Show current mode and saved default. |
| `/gentle:mode default normal`, `auto`, `yolo`, or `super-yolo` | Save the default for new primary sessions, leaving the current mode unchanged. |
| `/gentle:yolo` | Choose the session mode interactively; cancellation does not grant permission or save a default. Noninteractive callers see status. |
| `/gentle:yolo enable`, `disable`, or `status` | Existing shortcut; enable selects YOLO, disable selects Normal, and status distinguishes Super Yolo. |

In `/gentle:customize` → **Editor**, use **Session permissions** to change the current mode, or **Default permissions** to save a future-session preference. The original **YOLO: ON/OFF · session only** row still toggles the live mode; it does not save a default. Browsing, previews, and closing the menu do not grant permission.

Current-session selection takes precedence over the global default. Repository settings, visual profiles, and session transcript entries cannot supply a permission-mode default. Package-owned children do not inherit Auto or YOLO; a child launched while the session is in Super Yolo is Super Yolo for permission questions only (see the table). Their existing bounded delegation and safety paths remain in charge.

## Push permission identity

A guarded push is remembered by its operation and option variant, not its operands. Approving `git push origin main` also covers `git push origin feature` and `git push upstream main:release`, but not `--delete`, `--mirror` or a force refspec (`+main`). A single leading `git -C <directory>` prefix is recognized too; the directory is ignored for identity. `-d` shares `--delete`; `-f`, `--force` and `--force-with-lease` remain hard-blocked and a normal push grant never enables them.

Session and Always use the same identity (`gitPush:plain`, `gitPush:--delete`, `gitPush:--mirror`, `gitPush:--force`); only the lifetime differs. The Always choice writes `guardedCommandVariants` in the user-level config, so it survives a new session; only `allow` entries are honored there. Existing broad `guardedCommands.gitPush` entries keep their current meaning.

Only one literal `git push` command (optionally with that single `-C <directory>` prefix) is recognized. Quoted, expanded, redirected or compound commands, and options this guard does not classify (for example `-u` or `--tags`), never create or inherit a push-variant grant and never offer Always. **Allow for this session** can still remember such an exact command, but that grant applies only to the same exact text.

## What Auto checks

Auto intercepts eligible primary tool calls before their executors run, including `write`/`edit`, shell tools (`bash`, `bash_background`, `monitor`), custom/MCP tools, and nested calls dispatched through Pi's tool-event pipeline, such as codemode's `executeTool` calls. `read`, `grep`, `find`, and `ls` run without the classifier when every target is inside the project after symlink resolution, outside the Gentle config home, and the call carries only the tool's own arguments. A read whose path contains the user home or the Gentle config home (for example a directory walk from a parent of either) keeps the classifier. They leave no trace in the pause counters or the earlier-action history, and sensitive paths are still blocked by the sensitive-path guard. Any other read, including one outside the project, is classified, as are local edits, so an explicit read prohibition still applies there.

The classifier receives a bounded projection of captured live interactive requests, the proposed action and relevant earlier actions. For simple local script commands it can request bounded read-only inspection of exact host-selected files before deciding. This is evidence gathering, not permission to run a script. Tool output and arbitrary `role: user` transcript entries are not authority. Messages you type in the interactive terminal or in the desktop app (an RPC host started with `GENTLE_SHELL_INTERACTIVE_HOST=1`) count as live requests. A resumed transcript, headless RPC (no marker, including subagent children) or an extension-injected message alone cannot establish the live interactive intent Auto requires. If context cannot be safely represented, the action is not run.

A live request with an attached image still counts; its typed text is what the classifier receives. When a live request answers the assistant, the classifier also receives a bounded tail of the assistant message immediately before it, paired with the reply. That prompt is model-authored, untrusted context: it never authorizes anything by itself and only resolves what a short reply such as "yes" refers to. A reply authorizes only what its prompt concretely named, so authorize writes outside the project by naming the location (for example, "yes, write to `/path/.cache`"). Prompts that look secret-bearing are dropped, leaving the bare reply.

Earlier actions are optional evidence, not permission precedent. Auto retains at most 12 complete recent records within 4 KB, omits oversized records rather than truncating script contents, omits records that carry secret-shaped text instead of refusing later actions because of them, and clears this window on fresh human input. It still retains live human restrictions: a new instruction does not silently erase an earlier prohibition. A large previous write therefore does not consume every later action's classification budget.

Auto deliberately does not cache blanket approval for reads or command names. Files and script effects can change, so shell commands and other tools keep the check. In-project reads (`read`, `grep`, `find`, `ls`) run without the classifier, so a restriction such as “do not read private-notes.txt” is not enforced by Auto for them; sensitive paths stay blocked by the sensitive-path guard. Reads of a URL-scheme path, or of a directory that contains the Gentle config home or your home directory, are still classified.

Answers submitted through the first-party choice and questionnaire UI are captured directly by the host, not reconstructed from tool results. Auto keeps the actual selected label or free text alongside the complete displayed question/options as **untrusted context**, so a generic “Yes” retains its original scope. Valid answers can recover a paused Auto check. Opaque choice tokens never become permission text. Cancelled, stale, noninteractive, or unrelated-session responses grant nothing; mode/session changes revoke captured UI answers. An answer always stays trusted; its question is kept while it fits the 4 KB question budget, newest first. See [host-answer provenance](auto-permission-answers.md).

An allow verdict only returns control to the original executor and remaining guards. A denial blocks execution and asks the agent to find a materially safer action within the request—not hide the same effect behind a different tool, script, or delegate. If safe progress needs a real human decision, the agent must ask.

### Boundaries that never become Auto approval

- Existing hard denials, recognized destructive-operation confirmations, configured restrictions, sensitive paths, and explicit user constraints remain applicable.
- Auto cannot modify the permission store through the protected model tool paths to grant itself more authority.
- User-question tools, native review/maintenance consent, opaque-token decisions and delegation-control tools retain their independent contracts. The classifier does not answer them. Without an active review session permission, the only way the review question is answered without you is the opt-in [review consent policy](#review-consent-policy), which is independent of the permission mode. When a review session permission is active, the host answers it and the policy is skipped.
- The mode does not choose an unknown remote destination, account or credential, or authorize ambient credential discovery.
- Calls that execute outside Pi's intercepted tool pipeline are outside this hook's coverage. A custom tool is inspected by its name and arguments, not by executing or proving its implementation.

### Execution-surface guard

A tool call whose input sets `openProjectPaneIfMissing` to anything but `false` is blocked before any prompt or execution, in every mode including YOLO and super-YOLO, and in child sessions. The reason carries the stable code `gentle-ai.execution-surface.external-fallback-prohibited`; run the work through `subagent_*` or the native `Agent` in the current runtime instead, or stop and tell the user.

## Failure behavior and cost

Auto uses the **current session model and existing model registry/authentication** in an independent request. Ordinary checks remain tool-free; an eligible script check can inspect at most two complete 8 KB files, with at most three provider calls and a 60-second overall limit. Each provider call has a 20-second deadline. Only explicit script operands in simple shell commands, or `package.json` for supported package-script commands, are eligible. Compound commands, cwd-changing options (such as `bun --cwd nested check.ts`), substitutions and globs are not expanded; Auto does not crawl directories or execute a script to assess it. See [inspection limits and accounting](auto-permission-evidence.md). It does not ask the acting conversation to approve itself. Enabling or saving Auto discloses this additional inference; individual actions do not each ask for inference consent. Depending on the provider, these checks add token cost and latency.

Invalid or unavailable verdicts, errors, timeouts, cancellation and stale decisions do not authorize execution on their own. A provider error (for example a transient `503`) is retried twice with a short backoff while the action, mode, model and session stay current; if every attempt fails, the action is not run and the block names the classifier provider as the cause. Changing the action, model, mode or session invalidates a pending decision. Three consecutive denials, twenty total denials since the latest live input, or three counted unavailable checks without a usable verdict pause further eligible actions pending a safer human instruction. Contention (`busy`), cancellation and expired decisions do not count toward the unavailable-check limit. Long sessions keep a bounded window of your messages instead of pausing; see [Long sessions in Auto](#long-sessions-in-auto).

In the TUI or the desktop app, when Auto cannot decide (any outcome except `busy`, cancelled or expired decisions) or the classifier denies, Auto shows the reason and the exact action and asks you to approve that one action. An action whose input is too long to show in full is never offered for approval and stays blocked. Approval runs it after revalidation and does not count toward the pause; declining, a dialog failure or a headless host keeps the block, and it counts as before. Your approval counts as human evidence for the classifier, and the identical action (same tool, same input) is not asked again until your next message, a mode change, a branch switch or session replacement. Approval text that is secret-shaped is not sent to the classifier; only the identical-action rule applies to it.

Technical failures are not safety verdicts:

| Failure | What to do |
| --- | --- |
| Timeout | The action did not run; a timeout alone does not mean it is unsafe. Wait for the pending provider request to settle, then retry or use manual permissions. |
| Classifier still settling | Do not launch more checks to route around the pending request. This does not consume the unavailable-check limit. |
| Context over budget | Narrow the current action or use manual permissions. Repeating the same oversized input does not help. |
| Potentially sensitive evidence | The block names the class of context that held secret-shaped text (your recent messages, this action's input, the memory context, the working directory path, or a file Auto inspected), never the value. Remove it from context, use non-sensitive evidence or manual review; do not reveal credentials to secure approval. |
| No live human request | Provide a specific instruction in the current branch. A transcript alone is not restored authorization. |
| Invalid/truncated verdict | Retry later or use manual permissions. No action is authorized by a malformed reply. |

Changing to manual permissions is always a human decision; Auto never changes mode to recover itself.

The **Auto checks** status and `gentle-auto-permission` session entries account for classifier attempts separately, including denied calls that never produce a normal tool result. Available late usage is recorded when the same live session still owns it. These records are **not included in Pi's native conversation totals**; unavailable usage is not evidence that an attempt was free.

## Persistence and lifetime

The dedicated `permission-mode.json` in Gentle Pi's resolved user config home contains a strict versioned preference. Saving uses a private atomic replacement; malformed or unreadable existing preferences fall back to Normal and refuse an overwrite until repaired. Use the human command/menu path rather than asking model tools to edit this authority file.

Model `write`/`edit` calls keep the config home protected except for the main-channel updater's `dev-binary.json`, `channel.json`, `main/` and `tools/go`. Those destinations select or build executable code, so they still require authorization under the current mode's ordinary checks; Auto classifies them and can deny an update. They are not automatically allowed. Permission preferences, global and project `runtime-guardrails.json`, their parent directories and symlink aliases resolving to them stay blocked even if a classifier would allow the action. Other config-home state, including model routing, persona and privacy preferences, remains protected.

Shell recognition remains deliberately conservative: commands mentioning the config home or policy filenames can still be blocked. This change does not relax shell protection, authorize routing around a denial, or turn the hook into a sandbox.

Live mode selection is bound to the SessionManager, session ID and canonical Git clone identity, or the canonical workspace directory outside Git. Session replacement, shutdown and reload revoke live callbacks and pending actions. A newly initialized primary session may select its saved default; this is a new application of the global preference, not restoration of an old session grant. Disable the saved default as well if future sessions must stay Normal.

## Limits

Auto is contextual permission checking, **not an operating-system sandbox or a guarantee against prompt injection**. The model can misjudge an action; bounded file evidence, lexical guards and secret projection are not comprehensive inspection of scripts, their dependencies or tool implementations. Use constrained credentials and process/container isolation for containment.

The design follows Claude Code's general Auto approach, not a claim of identical proprietary classifier behavior. Offline tests establish gating, cancellation, precedence and SDK integration mechanics—not real-provider classification accuracy.

Reference: [Claude Code permission modes](https://code.claude.com/docs/en/permission-modes) and [Anthropic's Auto mode engineering article](https://www.anthropic.com/engineering/claude-code-auto-mode).

## Review consent policy

Super Yolo does not answer the RDD review question, and it does not change. If an unattended session should not stop on that question, set the **review consent policy** in `/gentle:rdd`. It only applies to interactive sessions: headless/RPC and child sessions do not use this policy, so setting it does not stop them from pausing for review consent. It is independent of the permission mode, off by default, and only decides who answers the existing review consent question for a candidate.

| Preset | Medium risk | High risk |
| --- | --- | --- |
| `manual` (default) | ask | ask |
| `risk-based` | approve | ask |
| `unattended` (explicit opt-in) | approve | approve |

- **Scope and source.** Choose it for this repository or machine-wide. A repository choice beats the machine-wide one, and `/gentle:rdd` (and the RDD row in `/gentle:customize`) names the deciding source once a policy is configured. "Use the machine-wide setting for this repository" clears the repository choice. Nothing changes for anyone who never configures it. A repository choice lives in that clone's Git common directory and never applies to another repository; a malformed policy file asks.
- **Same path.** An automatic answer replays the same consent envelope through the same `answer-consent` step as a manual one, applies to that candidate only (no session grant is created) and is recorded in the result as `review_consent_policy` plus a notice.
- **Unknown risk always asks.** A risk level that is not exactly `medium` or `high` is never answered automatically.
- **What stays human.** Maintenance and recovery authorization, abandonment and other opaque-token decisions are never answered by the policy, and the RDD kill switch (`/gentle:rdd`, `gentle-ai review mode disable`) and an explicit decline still work.
- **Approving a review is not delivery.** It approves running the review for that candidate. It never approves its findings, a commit, a push, a pull request or a release, which keep their own approval.
- A policy file can also set the `custom` preset to decline a level automatically; the selector only offers the three presets. The file needs `schema` and one action per risk level, for example:

  ```json
  {"schema":"gentle-pi.review-consent-policy/v1","preset":"custom","levels":{"medium":"approve","high":"decline"}}
  ```

  Each level takes one of `ask`, `approve` or `decline`. A file missing `schema` or a level is malformed and asks.
- **Where the file lives.** For one repository: `<git-common-dir>/gentle-pi/review-consent/policy.json`. Machine-wide: `<gentlePiConfigHome>/review-consent-policy.json`. The repository file beats the machine-wide one. On POSIX the file must be a regular file (not a symlink) owned by the current user, with no group or other write bits (for example `chmod 600`). Anything else is ignored and the policy asks. On Windows only the regular-file check applies.
