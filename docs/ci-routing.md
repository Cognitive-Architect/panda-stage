# Core CI

Daily PRs and pushes to `main` use [ci.yml](../.github/workflows/ci.yml):
the stable **Core CI** and **Final CI result** complete-check contexts (Windows execution, Ubuntu summary). Draft PRs also get separately named L2 early feedback while the existing complete-check path is retained.

Core runs diff whitespace checks, typecheck, lint, unit, integration, and
build. Changes limited to root README/AGENTS/DESIGN Markdown and `docs/**/*.md`
instead check whitespace and relative links without installing dependencies.
Mixed, unknown and empty diffs run Core; in mixed changes the route also checks applicable changed Markdown links using the same selection as L1/L2. A broken link in a mixed change is reported immediately. Independent checks still run and Core requires the original link outcome to pass. Unknown comparisons do not claim documentation validation. There is no file registration rule.

[ci-routing.cjs](../scripts/ci-routing.cjs) computes the cumulative validation scope, documentation links and local/early feedback. It compares the whole PR base to HEAD,
including deletions and both sides of renames. Deleted targets (including source or resource files) also check incoming links in all tracked Markdown, not unrelated old link debt. Inline and reference links are checked outside fenced code examples. The docs-only whitelist is unchanged. PRs check the actual synthetic merge candidate against its target base. Missing/invalid baselines expand to complete verification; HEAD^ is only a diagnostic diff, never proof of prior verification. Main pushes and manual dispatches always run the full path. The local L1 entry selects related tests from the current workspace and explicit changed test files; unknown/global/deleted inputs require the full path.

PR runs share an event/ref concurrency group and cancel superseded runs. Main and explicit manual requests use isolated run groups. Draft/Ready transitions trigger a new run without requiring a commit. **Final CI
result** succeeds only when Core succeeds; it remains the stable complete-check context. Actual repository protection is configured separately. L2 does not stand in for L3.

The retired subsystem aggregators and manual Full workflow are not daily
verification entry points. Use the commands in [package.json](../package.json)
and the [development guide](development.md) for local verification.

Local feedback and configuration checks:

```powershell
pnpm ci:feedback # HEAD vs current workspace, optional BASE_SHA for cumulative comparison
# For a committed slice or long mother PR, set both verified checkpoints:
$env:BASE_SHA = "<known cumulative ancestor>"
$env:SLICE_BASE_SHA = "<known slice-start ancestor>"
pnpm ci:feedback
Remove-Item Env:SLICE_BASE_SHA, Env:BASE_SHA
pnpm ci:full # explicit full local check
node --check scripts/ci-routing.cjs
pnpm exec vitest run tests/contract/ci-routing.test.ts tests/contract/ci-matrix.test.ts tests/contract/ci-local.test.ts tests/contract/ci-measure.test.ts tests/contract/ci-timing.test.ts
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

The router produces an exact candidate and one native matrix. The original Phase I construction
branch has a 16-job branch fallback; the current Phase II PR uses the configured repository variable when present. An explicit dispatch layout takes precedence over the repository variable `FLASH_CI_LAYOUT`, which overrides the branch default. Set it to `1` for serial fallback, including on the trial branch. Without an override, ordinary PRs and main retain the serial layout until
coverage and cost evidence support a switch. Explicit full runs can select
1, 4, 8 or 16 jobs. All layouts include both typechecks, ESLint, the full
unit/contract and integration configurations, and direct renderer/Electron builds.
Vitest uses native shards with two workers per shard. A failed shard does not
cancel unrelated checks. The first shard of each suite records the unsharded Vitest file manifest. Native module timing (environment/setup/collect/prepare/tests) is diagnostic, not coverage or wall-clock equivalence.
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
  requires expanding or stabilizing the input and checking the applicable cumulative candidate. Local results are not merge evidence.
  On natural Draft synchronize events the previous source head can select the latest slice **against the actual synthetic merge candidate**, only when both ancestry comparisons are known. Earlier explicit references and relative import/re-export chains through unchanged modules may enlarge the selection; unresolved/global changes widen to cumulative scope. Without an explicit reliable cumulative BASE_SHA the local receipt reports cumulative range and pending paths as unknown, even if the selected workspace/slice checks pass. Untracked files also receive Git whitespace checks without changing the index. The full cumulative plan remains visible even for 41→1 paths or a later docs-only slice. Use a stable checkout; observed Git-tracked/index/untracked input changes or an unidentified workspace turn an otherwise successful observation into pending, not a pass; existing failures remain failures. Status receipts preserve selected/pending paths and actual check argv; a failed command's output supplies its original diagnostic. Never infer complete coverage from the previous head or a clean workspace.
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
  for supported existing Electron verifiers in the same command, then the
  original verifiers run in order. An ordinary verifier failure preserves its
  diagnostic and makes the batch exit nonzero, but does not prevent later
  independent consumers from running. A failed or drifting shared build leaves
  its consumer pending; later consumers prepare independently and never borrow
  its unverified outputs. SIGINT/SIGTERM, conventional 130/143 exit statuses
  and Windows Ctrl+C (0xC000013A) report an interrupted check and stop the
  batch with remaining checks pending;
  another signal does not prove cancellation (for example, SIGKILL may be an
  out-of-memory kill). Source edits, ignored public inputs,
  unrecognized script arguments or artifact changes fall back to rebuild or
  standalone verification. Existing `pnpm verify:*` entries are unchanged. The shared-output slot is exclusive among `ci:verify` invocations; a busy or abandoned lock reports its exact location. Confirm all using verifier/build processes including children are stopped before manually removing an abandoned lock; otherwise use an isolated checkout. Standalone builds must not race the same output directory. Set `CI_LOCAL_SESSION` to a session identifier only to compare possible cross-command build reuse; shadow comparisons independently compare the parsed script and ordered arguments as well as candidate, environment and artifacts; absent command evidence cannot match. They always rebuild and do not grant reuse. Input/output drift reports an unverified observation.
- `pnpm ci:full`: explicit uncached complete checks, independent of Draft or
  CI routing.

The caches are local computation data, never successful validation records.
Natural Windows CI still executes its actual checks. Across runs, carry
unverified changes through the cumulative PR diff; no previous result is
substituted unless its full identity and scope can be demonstrated. The current implementation never grants cross-run coverage credit on the basis of a shadow result. For a native failed-job rerun, attempt-qualified artifacts and authoritative job ownership preserve earlier independent successes only for tasks GitHub did not rerun; current failures cannot be overwritten by older green receipts. The complete plan and Core/Final verdict remain authoritative. It does not restore experimental transformation caches, migrate tests to Linux, or disable test isolation by default.

## Measure rather than guess

Export the GitHub Actions workflow-run JSON and its complete jobs JSON (all
pages, same run and attempt). `pnpm ci:measure run.json jobs.json`
reports queue time, selected feedback/first failed check **completion**
latency, the final result, observed runner minutes/concurrency and unfinished
jobs. Export the jobs response envelope including the correct `total_count`;
bare arrays and truncated/mismatched plan snapshots are not complete evidence. Paginated envelopes (e.g. `gh api --paginate --slurp`) can be supplied together; duplicate identities are deduplicated only when their records agree. Optional fourth JSON input (after blocked intervals) records explicitly observed first-error-log and agent-received-feedback entries with `run`, `attempt`, `jobId`, `kind`, `at` and optional location, original fragment, possibleCause and rerunCommand (string or argv). Log timestamps must fall inside the named job window; skipped jobs or missing/contradictory timestamps cannot establish observations. Delivery to the Agent may occur after a job ends. The receipt links the run/head/job and separates known running windows from unknown windows and incomplete snapshots. Missing observations remain null, separate from check completion.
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

### Continuous mother-PR handoff

For every slice and repair, record in the existing issue/PR conversation: contract item, exact previous→produced commit, actual changed scope, independent review's specific target and decision, actual/retained validation evidence, known failures and remaining scopes, and next slice. Keep original finding numbers. If a new change invalidates an earlier review, review the affected overlap, not the entire unchanged history. If interrupted, inspect the current PR HEAD and cumulative missing coverage before editing. Do not treat a cancelled workflow's missing final step as success. Do not block unrelated work while a valid independent check is in progress. At final delivery use the latest actual candidate and distinguish delivered, independently reviewed, validated, integrated, and unverified. No automatic merge, rerun, or new issue is implied.

Attempt-qualified artifacts retain earlier failures and successes instead of overwriting an old attempt. The **shadow only** comparison reads independently obtained same-PR Actions metadata and digest-checked historical artifacts within a bounded budget; comparison failure does not block CI, and `authorizedReuse` is empty. For static type/lint observations, different source heads or base/tree identities may be compared only after independent prior merge-parent/tree binding, known ancestry and equal applicable Git inputs (including mode, rules, configuration and lockfile) and toolchain/runtime. For regular 100644 blobs the prediction excludes Markdown (.md) and PNG/JPEG/WebP/GIF/SVG images under docs/. Both type checks also exclude the standalone eslint.config.mjs, which lint retains. Renderer types also exclude the separate tsconfig.electron.json. These exceptions do not change docs-only routing. Unknown or changed inputs, untrusted or missing origins, new failures and platform-sensitive checks retain execution. Even a matched prediction retains actual execution. Do not use old JSON as permission to skip tests. Use original complete layout or `pnpm ci:full` for fallback.

The phase breakdown separates measured checkout/setup (setup-node cache may only be observable as a combined phase), install, assigned execution, artifact upload, Core coverage and Final scheduling. Missing timestamps stay unknown. Native shard balance comparison is **offline-estimate-only**: complete exact current file coverage, same platform, runtime and attempt are prerequisites; unknown/new file weights are explicit, and the native layout is still executed. Do not equate aggregate worker timing with elapsed wall time, or simulated balance with a measured speedup. Keep Windows route and existing typecheck tool unless same-candidate evidence supports an alternative, with exact diagnostic/file coverage and normal fallback.
