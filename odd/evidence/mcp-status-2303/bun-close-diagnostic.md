# One authorized Bun-close diagnostic

This diagnostic completed, but **does not replace the failed five-pass/one-fail self-check**. No suite was rerun or declared green.

- Same retained isolated runner, Node 22.23.4 / existing Bun 1.3.13, unchanged source and 20,000 ms `execFile` deadline/default SIGTERM.
- Exactly one `bun …/worker-process-exit.ts close` invocation.
- Rejection: none. Child exited naturally with code 0, no signal, killed false.
- Partial/full stdout: one actual result JSON, kind aborted, child elapsed 197.26 ms, workerExited false. Stderr empty.
- Parent observed real exit/close after approximately 8,076.7 ms.
- Before and after: tree `4cc11be8202a5743e0e33b91743021f82a569cc5`, all 2,950 tracked files/modes, working bytes match index.

The original Bun-close rejection at approximately 20,023 ms was not reproduced. Its exit/signal details remain unavailable; this new success does not establish that failure's cause or prove a fix. No watchdog, resource-contention or flakiness cause is asserted.

`bun-close-diagnostic.tar.gz` preserves the single diagnostic observer source and raw stdout/stderr, with an integrity manifest. The observer records real child events and error fields; it does not emit a fake child exit record or alter test assertions.

The diagnostic authorization is exhausted. Source is unchanged and current preservation is verified, but the original focused check remains failed. Codemode package, independent verification and full-suite qualification remain pending. Further work requires an explicit disposition—separate Bun process-lifetime investigation or retaining partial proof—not blind reruns until green. No publication, release, activation or approval occurred.
