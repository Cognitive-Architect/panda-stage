# Core CI

Daily PRs and pushes to `main` use [ci.yml](../.github/workflows/ci.yml):
the Windows **Core CI** and **Final CI result** complete-check contexts. Draft PRs also get separately named L2 early feedback while the existing complete-check path is retained.

Core runs diff whitespace checks, typecheck, lint, unit, integration, and
build. Changes limited to root README/AGENTS/DESIGN Markdown and `docs/**/*.md`
instead check whitespace and relative links without installing dependencies.
Mixed, unknown and empty diffs run Core; there is no file registration rule.

[ci-routing.cjs](../scripts/ci-routing.cjs) only determines this docs-only
scope and checks documentation links. It compares the whole PR base to HEAD,
including deletions and both sides of renames. PRs check the actual synthetic merge candidate against its target base. Missing/invalid baselines expand to complete verification; HEAD^ is only a diagnostic diff, never proof of prior verification. Main pushes and manual dispatches always run the full path. The local L1 entry selects related tests from the current workspace and explicit changed test files; unknown/global/deleted inputs require the full path.

PR runs share an event/ref concurrency group and cancel superseded runs. Main and explicit manual requests use isolated run groups. Draft/Ready transitions trigger a new run without requiring a commit. **Final CI
result** succeeds only when Core succeeds; it remains the stable required
branch-protection context. L2 does not stand in for L3.

The retired subsystem aggregators and manual Full workflow are not daily
verification entry points. Use the commands in [package.json](../package.json)
and the [development guide](development.md) for local verification.

Configuration checks:

```powershell
pnpm ci:feedback # HEAD vs current workspace, optional BASE_SHA for cumulative comparison
pnpm ci:full # explicit full local check
node --check scripts/ci-routing.cjs
pnpm exec vitest run tests/contract/ci-routing.test.ts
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
PR tests 16 Windows jobs; ordinary PRs and main retain the serial layout until
coverage and cost evidence support a switch. Explicit full runs can select
1, 4, 8 or 16 jobs. All layouts include both typechecks, ESLint, the full
unit/contract and integration configurations, and direct renderer/Electron builds.
Vitest uses native shards with two workers per shard. A failed shard does not
cancel unrelated checks. The first shard of each suite records the unsharded
Vitest file manifest, and the Core summary checks actual per-file receipts for
missing/duplicate files, wrong candidate and failures, including skip counts.
Final's existing check name remains unchanged. Machine execution time in the
receipt excludes checkout and preparation; use Actions job timestamps for total
runner occupancy and end-to-end timings. The single-job compatibility layout executes the original complete command chain without matrix report artifacts; it is not permission to accept missing receipts on parallel layouts.
