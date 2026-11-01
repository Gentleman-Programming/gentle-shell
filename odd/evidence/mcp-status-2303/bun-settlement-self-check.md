# Bun settlement-only lifetime harness: self-check passed

Native test-only commit `3b857888dd3e70a7508634c6fc5ed8fb0578e4b3` (tree `d3a5ca877ef366fb92942ea3ecfd0931097275bd`) builds on `85a0576`. It changes only `packages/codemode/test/worker-lifetime.test.ts`. For Bun, the test reads the first stdout line within the unchanged 20 s limit, requires empty stderr, one result record, the expected kind and child-reported elapsed time below 1,000 ms, and then kills the child. Node cases still require zero exit through `execFile` and the conservative post-result exit bound. The fixture and production code are unchanged.

Rationale: the standalone reproducer (`bun-worker-repro/`) shows that Bun 1.3.13 cannot interrupt WebAssembly in a terminating worker and stays alive despite `unref()` until it returns.

Root `npm run check`: exit 0. The isolated container self-check ran once, with every step exiting 0:

| Case | Result | Duration |
|---|---|---:|
| Node abort / timeout / close | passed | 305 / 371 / 241 ms |
| Bun abort / timeout / close | passed | 204 / 319 / 192 ms |

The full codemode package passed 226 tests, with 0 failed or pending. The pre-test tree was 4cc (`85a0576`); after applying only the one file, both the pre-test and post-test tree were d3a5, with all 2,950 files and working bytes matching the index.

Previously, Bun cases took 8–20 s and Bun close failed at about 20 s. Those failures remain recorded and are not relabeled. Independent verification and full-suite qualification are still pending. `bun-settlement-self-check.tar.gz` contains the exact script, step commands, streams, exits and JSON reports.
