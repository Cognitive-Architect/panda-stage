# Core CI

Daily PRs and pushes to `main` use [ci.yml](../.github/workflows/ci.yml):
the stable **Core CI** and **Final CI result** complete-check contexts (Windows execution, Ubuntu summary). Draft PRs also get separately named L2 early feedback while the existing complete-check path is retained.

Core runs diff whitespace checks, typecheck, lint, unit, integration, and
build. Changes limited to root README/AGENTS/DESIGN Markdown and `docs/**/*.md`
instead check whitespace and relative links without installing dependencies.
Mixed, unknown and empty diffs run Core; in mixed changes the route also checks applicable changed Markdown links using the same selection as L1/L2. A broken link in a mixed change is reported immediately. Independent checks still run and Core requires the original link outcome to pass. Unknown comparisons do not claim documentation validation. There is no file registration rule.

[ci-routing.cjs](../scripts/ci-routing.cjs) computes the cumulative validation scope, documentation links and local/early feedback. It compares the whole PR base to HEAD,
including deletions and both sides of renames. PRs check the actual synthetic merge candidate against its target base. Missing/invalid baselines expand to complete verification; HEAD^ is only a diagnostic diff, never proof of prior verification. Main pushes and manual dispatches always run the full path. The local L1 entry selects related tests from the current workspace and explicit changed test files; unknown/global/deleted inputs require the full path.

PR runs share an event/ref concurrency group and cancel superseded runs. Main and explicit manual requests use isolated run groups. Draft/Ready transitions trigger a new run without requiring a commit. **Final CI
result** succeeds only when Core succeeds; it remains the stable complete-check context. Actual repository protection is configured separately. L2 does not stand in for L3.

The retired subsystem aggregators and manual Full workflow are not daily
verification entry points. Use the commands in [package.json](../package.json)
and the [development guide](development.md) for local verification.

Local feedback and configuration checks:

```powershell
pnpm ci:feedback # HEAD vs current workspace, optional BASE_SHA for cumulative comparison
pnpm ci:full # explicit full local check
node --check scripts/ci-routing.cjs
pnpm exec vitest run tests/contract/ci-routing.test.ts tests/contract/ci-matrix.test.ts tests/contract/ci-local.test.ts tests/contract/ci-measure.test.ts
git diff --check
```

The CI contract checks Core commands, docs-only behavior, concurrency and
the stable final result.

OWNER decides whether to merge from Core PASS, the current feature's targeted
validation and Windows Electron UAT where needed. Historical suite reruns and
Full/proof chains are not merge prerequisites.

A failure introduced or triggered by the PR, or whose independence is
uncertain, must be fixed. A known unrelated failure may be accepted only when
its exact check is identified, evidence proves it already fails on base/main
or an existing issue tracks it, the receipt records the cause and tracking
issue, and OWNER explicitly agrees to proceed. CI does not waive red checks
or authorize automatic merges.

## Complete-check matrix trial

The router produces an exact candidate and one native matrix. The construction
PR tests 16 Windows jobs by default. An explicit dispatch layout takes precedence over the repository variable `FLASH_CI_LAYOUT`, which overrides the branch default. Set it to `1` for serial fallback, including on the trial branch. Without an override, ordinary PRs and main retain the serial layout until
coverage and cost evidence support a switch. Explicit full runs can select
1, 4, 8 or 16 jobs. All layouts include both typechecks, ESLint, the full
unit/contract and integration configurations, and direct renderer/Electron builds.
Vitest uses native shards with two workers per shard. A failed shard does not
cancel unrelated checks. The first shard of each suite records the unsharded Vitest file manifest.
In each test process, the native reporter snapshots selected test identities
and modes before execution, then checks final identity/status against the
JSON report (including duplicate-named tests). Required cases cannot be
replaced by skipped cases, and a whole required suite with zero executed
cases fails closed. Predeclared non-selected cases and todo remain distinct;
Vitest does not expose the reason for every conditional skip, so it stays
unknown rather than fabricated. The Core summary checks file/identity
coverage and available failure/cancellation/receipt diagnostics. A missing or
damaged receipt cannot interrupt other valid results or turn the run green.
Final's existing check name remains unchanged. Machine execution time in the
receipt excludes checkout and preparation; use Actions job timestamps for total
runner occupancy and end-to-end timings. The single-job compatibility layout executes the original complete command chain without matrix report artifacts; it is not permission to accept missing receipts on parallel layouts.

## Local feedback and calculation reuse

- `pnpm ci:feedback`: targeted ESLint, changed tests, Vitest static related tests
  and source-reading contracts from the workspace. For a cumulative branch set
  `$env:BASE_SHA = '<verified comparison SHA>'` first; this is comparison, not
  proof of earlier coverage. Exit 2 means the scope is uncertain/global and
  requires explicit `pnpm ci:full`. Local results are not merge evidence.
- `pnpm ci:types` and `pnpm ci:lint`: TypeScript noEmit native incremental
  check (separate Renderer/Electron files), and ESLint content cache.
  Source changes are checked; tool/config/lock/environment changes namespace
  calculation caches. Missing, corrupt or contended caches recompute.
  `$env:CI_NO_CACHE = '1'` disables calculation/build reuse for the current
  invocation; remove it with `Remove-Item Env:CI_NO_CACHE`.
- `pnpm ci:watch:renderer`, `pnpm ci:watch:electron`: optional native noEmit
  watch in the current development session, stopped when no longer needed.
  Do not start both automatically when resources are limited.
- `pnpm ci:verify verify:workbench verify:docked-shots`: one clean build
  for supported existing Electron verifiers in the same command, then each
  original verifier actually runs. Source edits, ignored public inputs,
  unrecognized script arguments or artifact changes fall back to rebuild or
  standalone verification. Existing `pnpm verify:*` entries are unchanged.
- `pnpm ci:full`: explicit uncached complete checks, independent of Draft or
  CI routing.

The caches are local computation data, never successful validation records.
Natural Windows CI still executes its actual checks. Across runs, carry
unverified changes through the cumulative PR diff; no previous result is
substituted unless its full identity and scope can be demonstrated. The
current implementation does not adopt arbitrary cross-run success records,
restore experimental transformation caches, migrate tests to Linux, or disable
test isolation by default.

## Measure rather than guess

Export the GitHub Actions workflow-run JSON and its complete jobs JSON (all
pages, same run and attempt). `pnpm ci:measure run.json jobs.json`
reports queue time, selected feedback/first failed check **completion**
latency, the final result, observed runner minutes/concurrency and unfinished
jobs. Export the jobs response envelope including the correct `total_count`;
bare arrays and truncated/mismatched plan snapshots are not complete evidence.
Only a verified applicable scope and terminal successful Core/Final plus
overall workflow success may supply `finalCompleteSeconds` and
`eligibleForSuccessComparison`. A lone successful Final step or a failure
elsewhere keeps only the observed Final timestamp, not a successful full
result. Observed resource totals remain separate from complete costs; when
coverage/pagination/timestamps are incomplete, full cost and concurrency are
null. A partial retry records its known job intervals and cumulative observed
Final success timestamp, not the complete prior-attempt cost. Do not count scope expansion as a successful L2 validation.
A failed step's completion is an upper bound on first actionable log time.
Earlier attempts, canceled runs and prewarming are separate run records. Retry
latencies from the initial trigger are cumulative, not a new cold-start
measurement. For actual Agent downtime optionally pass a JSON array of
`{"start":"ISO timestamp","end":"ISO timestamp"}` intervals; the tool takes their union.

For the eight representative change types keep matching start/end definitions
and environment. Record cold/warm, consecutive edits, repair and final
candidate evidence as applicable; no Cartesian product or automatic extra
full runs. Record actual Agent blocked-time intervals separately (overlap
counts once). Same-scope speedup, avoided work, and elapsed waiting are
different quantities. Unmeasured comparisons remain pending. A single clean
Linux test run does not replace Windows, installed Electron, hardware or
creative UAT. If the new matrix cannot preserve coverage, select serial
layout 1 and revalidate the affected candidate; no performance hard gate.

Example: a snapshot containing only one completed Final job reports
`observedFinalSuccessFromInitialTriggerSeconds` and its observed runner
minutes, while `completeData=false`, `eligibleForSuccessComparison=false`,
`finalCompleteSeconds=null`, and `completedRunnerMinutes=null`.
A workflow that failed despite a successful Final is likewise not eligible.
Capture the same-candidate, same-scope success evidence before calculating a
speedup; the measurement helper does not infer that comparability from job names.
