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
