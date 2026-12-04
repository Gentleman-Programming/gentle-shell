# 3318 nan plan-aware provider and models
Issue Gentleman-Programming/gentle-shell#3318 (NOT yet status:approved; user chose "Implementar y abrir el PR ya"). Branch feat/3318-nan-plan-aware-models from upstream/main a71b949fc. PR from fork achede22 to upstream. Same flow as PR #3703 (#3314): git identity already set locally (achede22 noreply), gh active account achede22.

## Specs
S1. "Name the provider by entitlement, not just by vendor: `NaN · Gentle plan`, `NaN · Inference`, `NaN · Premium`, `NaN · Community` — derived from `GET /v1/models` and, where available, the quota endpoint the shell already reads (`cloud-api.nan.builders/api/usage/quota`, `lib/shell-usage.ts:93`)."
S2. "Offer only the models that key can call. When discovery succeeds, the returned entitlement is the source of truth for the picker, not the union with the packaged catalog."
S3. "Never present the whole catalog as usable when discovery failed. Mark it unverified and say so, instead of silently showing nine models the plan does not include."
S4. "Apply the same filter in `/gentle:profiles`, so an imported preset cannot name a model the active plan cannot call."

## Findings (explorer, 2026-12-04; read until here before coding)
- Pi Provider type (node_modules/@earendil-works/pi-ai/dist/models.d.ts:72-132): `getModels()` = complete sync catalog; optional `filterModels(models, credential)` (:127-130) is the sanctioned credential-scoped availability hook; `Models.getAvailable()` applies it. Picker uses getAvailableSnapshot (pi-coding-agent modes/interactive/components/model-selector.js:106) and /gentle:profiles uses ctx.modelRegistry.getAvailable() (extensions/gentle-ai.ts:4284-4303), so ONE `filterModels` in lib/nan-provider.ts feeds both S2 and S4's panel.
- Provider.name is read per call and not cached (model-registry.js:99-101, provider-composer.js:397-401); no publish hook for it, so a getter/mutable field mutated inside refreshModels `publish.update` is the only way to get S1. Model.name is replaced with the whole catalog on refresh.
- Already on upstream main (#3702 and earlier): lib/nan-provider.ts createCatalogConfig sets `catalog = knownChatModels(ids)` on successful live discovery (intersection with known ids, empty array authoritative); failure/offline keeps OFFLINE_MODELS = full CHAT_MODELS (comment: "declares documented chat support, not key entitlement"). The gap is S3 (offline/failed = full list shown as usable) and S1.
- Quota (lib/shell-usage.ts:77-96, :303-311): response has per-model caps/usage, NO plan/tier field; parseNanQuota returns plan: undefined. No "Gentle plan/Inference/Premium/Community" strings exist in the repo. OPEN DECISION: how to derive the plan name without a plan field (heuristic from the entitled id set / presence of cap per model vs shared credit pool, or fall back to plain "NaN" when it cannot be derived honestly). Prefer never inventing a plan: show `NaN` + only a plan when derivable, and say so in the PR.
- /gentle:profiles import validation is format-only (lib/model-routing-authority.ts:27-28,63-110; lib/agent-profiles.ts:691-713); the only existing availability gate is the live-orchestrator switch gentle-ai.ts:6426-6443. S4 flag point: when applying/importing, mark/refuse rows whose model is not in getAvailable (needs a design pass; keep small).
- Tests to model on: tests/nan-provider.test.ts (:137,:353,:438,:487), tests/nan-provider-runtime.test.ts, tests/shell-usage.test.ts:240-281, tests/agent-profiles.test.ts. Runner: node --experimental-strip-types --test tests/<f>.test.ts; full pnpm test (~10 min, run in background); typecheck pnpm run typecheck (needs pnpm install; already done once, node_modules present).
- IMPORTANT: lib/nan-provider.ts has a GENERATED mirror runtime/nan-provider.mjs; after editing run `pnpm run build:runtime-modules`. On this machine (Node 26) it also rewrites whitespace in 4 unrelated runtime files (launcher, native-review-cli, review-integration-v2, tower-snapshot): `git checkout` those four, keep only runtime/nan-provider.mjs, and ensure its diff is only your change.
- Docs: README.md:503-512 (discovery + "Offline fallback" bullet must be reworded for unverified marking), docs/gentle-shell.md:262-278, docs/readme-reference.md:1124-1252,1347.
- Known pre-existing failures on pristine main (do not count): tests/review-relay-transport-agent "capture forwards no selection", tests/package-files "runs on a Node without TypeScript type stripping", tests/verify-package-files "reconciles the STATUS diagnostic runtime"; asset-installation-runtime SDK test is flaky under full-suite load.
- Risk: item 3 (changes what the picker/profiles consume; shared nan-provider code) and arguably item 6 if untested. Native RDD review is due when high; last time the reviewer model nan/deepseek-v4-flash exhausted output (declare unavailable, do not retry blindly). An independent gentle-ai-verify pass is the plan.

## Tasks
- [ ] T1 S2,S3 filterModels in lib/nan-provider.ts: live entitlement filters; failed/unverified -> marked unverified (design: model/provider name suffix and/or hide unverified) + tests + regenerate runtime mirror — commit:
- [ ] T2 S1 provider display name by entitlement (only when derivable) + tests — commit:
- [ ] T3 S4 /gentle:profiles: flag or refuse models outside getAvailable on import/apply + tests — commit:
- [ ] T4 docs (README, docs/gentle-shell.md, readme-reference), full suite, verifier, PR as achede22 — commit:

## Log
L1 (user) "seguimos con el otro issue ... con su PR https://github.com/Gentleman-Programming/gentle-shell/issues/3318" ; then chose option "Implementar y abrir el PR ya" knowing the issue has no status:approved yet (Alan may narrow scope as happened with #3314).
L2 Exploration done (findings above). No code written yet. User asked whether to compact or start a new session; recommendation: new session, resume from this file.
