# Final bounded lifetime result: partial

The final validated filter executed all six intended cases. The targeting incident is resolved, but the original Bun assertions fail. No more correction or full-suite run followed.

| Runtime | abort | timeout | close |
|---|---|---|---|
| Node 22.23.4 | passed | passed | passed |
| Bun 1.3.13 | failed | failed | failed |

CLI exit: **1**. JSON: 3 passed, 3 failed, 8 unrelated filtered; no skipped targets. The original `worker-lifetime.test.ts:219` assertion expected two stdout lines and received one for every Bun case (~8075/7867/7967 ms per case). No source, runtime, fixture, timeout or assertion was changed; no raw fixture or test retry ran.

The prior host baseline/candidate qualification also reproduced these three Bun assertion failures. That is relevant baseline evidence, not a claim of a matching Linux baseline run or a new MCP regression. Host synchronous-exit control had already falsified a buffering-only fix. No justified harness-only correction was identified.

Source preservation exited 0: all 2,950 tracked files/modes remain tree `d93ae646651ca5050e23faf52230003f1aaaf14f`, native API commit `c8fb968ea8c5672e11217b02610a729a80cac881`. The isolated container remains retained, with its prior isolation constraints unchanged.

`clean-runner-lifetime.tar.gz` preserves raw commands/environment, merged streams, actual exit, per-case JSON and preservation evidence from logs 30–32. The invalid invocations remain separately recorded in `clean-runner-narrow.tar.gz`; none are relabeled as coverage.

T7 is blocked on an explicit decision. A possible narrow harness repair would observe actual child-process exit from the parent instead of relying on Bun's missing exit-hook record, while preserving cancellation, exit-code and timing guarantees. This proposal is not implemented or verified. Alternatives are explicitly Node-only qualification with Bun failures documented, or deferral. No option silently drops Bun or grants publishing/approval. T4 remains pending; the full suite has not been rerun or declared green.
