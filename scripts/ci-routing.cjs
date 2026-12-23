const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync, appendFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
function isDocsOnly(files) {
  return files.length > 0 && files.every(file => /^(?:(?:README|AGENTS|DESIGN)\.md|docs\/.+\.md)$/.test(file.replaceAll('\\', '/')));
}

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

// A comparison point is not a previous passing result. Never infer coverage from HEAD^.
function resolveCommit(requested) {
  if (!requested || /^0+$/.test(requested)) return null;
  try { return git(['rev-parse', '--verify', '--end-of-options', `${requested}^{commit}`]); } catch { return null; }
}

function containedCommit(head, base) {
  if (!base) return null;
  if (base === head) return base;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', base, head], { cwd: root, stdio: 'ignore' });
    return base;
  } catch { return null; }
}

function comparisonBase(head, requested) {
  return containedCommit(head, resolveCommit(requested));
}

function diagnosticBase(head) {
  try { return git(['rev-parse', '--verify', `${head}^`]); }
  catch {
    return execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'], { cwd: root, input: '', encoding: 'utf8' }).trim();
  }
}

function changedFiles(base, head, includeDeleted = true) {
  const args = ['diff', '--name-only', '--no-renames', '-z'];
  if (!includeDeleted) args.push('--diff-filter=ACMRT');
  return execFileSync('git', [...args, base, head], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
}

function checkDocs(base, head) {
  checkDocFiles(changedFiles(base, head, false));
}

function checkDocFiles(files) {
  const errors = [];
  for (const file of files.filter(file => isDocsOnly([file]) && existsSync(path.join(root, file)))) {
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+['"][^'"]*['"])?\)/g)) {
      const target = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) continue;
      const targetPath = decodeURIComponent(target.split('#', 1)[0]);
      if (!targetPath) continue;
      const resolved = path.resolve(root, path.dirname(file), targetPath);
      if ((!resolved.startsWith(root + path.sep) && resolved !== root) || !existsSync(resolved)) errors.push(`${file}: invalid link ${target}`);
    }
  }
  if (errors.length) throw Error(errors.join('\n'));
}

function workingFiles(base) {
  const diff = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base], { cwd: root, encoding: 'utf8' });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' });
  return [...new Set((diff + untracked).split('\0').filter(Boolean))];
}

// Only explicit, statically related TS/TSX paths qualify for early feedback.
// Global inputs, deleted files, runtime resources and unknown paths expand scope.
function feedbackKind(files) {
  if (isDocsOnly(files)) return 'docs';
  const source = files.filter(file => !isDocsOnly([file]));
  if (!source.length || source.some(file => !existsSync(path.join(root, file)))) return 'full';
  if (source.some(file => !/^(src\/(?:renderer\/features|domain|shared)\/.*\.tsx?|tests\/(?:unit|contract|integration)\/.*\.test\.ts)$/.test(file))) return 'full';
  if (source.length > 40) return 'full'; // bound the early-feedback invocation, not final coverage
  return 'related';
}

function validationPlan({ head, requested, event, draft, local, force, expectedHead }) {
  const resolvedBase = resolveCommit(requested);
  const base = containedCommit(head, resolvedBase);
  const diffBase = base || diagnosticBase(head);
  const mode = local ? 'L1' : event === 'pull_request' && draft && !force ? 'L2' : 'L3';
  if (expectedHead && ((expectedHead !== head && !comparisonBase(head, expectedHead)) || (resolvedBase && !base))) throw Error('Checked-out candidate does not contain the declared PR head and base');
  const files = local ? workingFiles(diffBase) : changedFiles(diffBase, head);
  const full = force || event === 'workflow_dispatch' || event === 'push' || event === 'merge_group' || !base;
  const kind = full ? 'full' : feedbackKind(files);
  return { mode, base: diffBase, trustedDiff: Boolean(base), head, tree: git(['rev-parse', `${head}^{tree}`]),
    docsOnly: !full && isDocsOnly(files), docsCheck: Boolean(base) && files.some(file => isDocsOnly([file])), kind, files, local, reason: full ? (!base ? 'Unknown comparison; full verification required' : 'Full request or final main candidate') : 'Cumulative difference; no prior result reused' };
}

function runNodeTool(tool, args) {
  const result = spawnSync(process.execPath, [path.join(root, 'node_modules', tool), ...args], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${tool} failed (status ${result.status ?? 'signal'})`);
}

// Repository source-inspection tests deliberately read files instead of importing
// them. Supplement the native static graph from their literal paths/basenames,
// and include contract tests on source edits. Unresolvable source reads are
// conservatively included rather than silently treated as unrelated.
function sourceInspectionTests(sources) {
  if (!sources.length) return [];
  const tests = execFileSync('git', ['ls-files', '-z', 'tests/unit', 'tests/contract', 'tests/integration'], { cwd: root, encoding: 'utf8' }).split('\0');
  return tests.filter(file => {
    if (!file.endsWith('.test.ts') || !existsSync(path.join(root, file))) return false;
    if (file.startsWith('tests/contract/')) return true;
    const text = readFileSync(path.join(root, file), 'utf8').replaceAll('\\', '/');
    if (!/readFile(?:Sync)?\s*\(/.test(text)) return false;
    if (sources.some(source => text.includes(source) || text.includes(path.basename(source)))) return true;
    return /['"]src['"]|\bsrc\/[^'"\s]+\$\{/.test(text);
  });
}

function checkPlanDocs(plan) {
  if (plan.docsCheck) checkDocFiles(plan.files);
}

function runFeedback(plan) {
  if (plan.local) execFileSync('git', ['diff', '--check', plan.base], { cwd: root, stdio: 'inherit' });
  else execFileSync('git', ['diff', '--check', plan.base, plan.head], { cwd: root, stdio: 'inherit' });
  if (plan.kind === 'docs') return checkPlanDocs(plan);
  // Surface the first error now, but still run the selected business checks.
  try { checkPlanDocs(plan); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  if (plan.kind === 'full') {
    console.log('No reduced selection claimed. Full CI required: pnpm ci:full');
    if (plan.local && !process.exitCode) process.exitCode = 2;
    return;
  }
  const files = plan.files.filter(file => !isDocsOnly([file]));
  // ESLint and Vitest receive data as argv, never interpolated shell input.
  runNodeTool('eslint/bin/eslint.js', ['--', ...files]);
  // Vitest's related command does not select the changed test itself reliably.
  // Run explicit test paths separately; addition/removal of shared inputs widens
  // integration rather than treating dynamic references as a static graph.
  const sources = files.filter(file => file.startsWith('src/'));
  const directTests = [...new Set([...files, ...sourceInspectionTests(sources)])];
  const broadIntegration = files.some(file => /^(src\/shared\/|src\/domain\/(?:models|services)\/)|(?:save|recover|ipc|media|export|audio|ffmpeg)/i.test(file));
  for (const suite of ['unit', 'integration']) {
    const config = suite === 'integration' ? ['--config', 'vitest.integration.config.ts'] : [];
    const common = [...config, '--run', '--maxWorkers=2'];
    if (suite === 'integration' && broadIntegration) {
      runNodeTool('vitest/vitest.mjs', ['run', ...common]);
      continue;
    }
    const direct = directTests.filter(file => suite === 'integration' ? file.startsWith('tests/integration/') : /^tests\/(?:unit|contract)\//.test(file));
    if (direct.length) runNodeTool('vitest/vitest.mjs', ['run', ...common, ...direct]);
    if (sources.length) runNodeTool('vitest/vitest.mjs', ['related', ...common, '--passWithNoTests', ...sources]);
  }
  console.log('Early feedback only: selected checks above; any empty suite is not full coverage. Typecheck, complete suites and build remain in full CI.');
}

function runCli() {
  const command = process.argv[2];
  const local = command === 'local';
  const head = git(['rev-parse', '--verify', '--end-of-options', `${process.env.HEAD_SHA || 'HEAD'}^{commit}`]);
  const requested = process.env.BASE_SHA || (local ? 'HEAD' : '');
  if (command === 'check-docs') {
    const base = comparisonBase(head, requested);
    if (!base) throw Error('Cannot claim documentation validation without a reliable comparison');
    checkDocs(base, head); return;
  }
  if (!['scope', 'feedback', 'local'].includes(command)) throw Error(`Unknown command: ${command}`);
  const plan = validationPlan({ head, requested, event: process.env.CI_EVENT, draft: process.env.PR_DRAFT === 'true',
    local, force: process.env.CI_FORCE_FULL === 'true', expectedHead: process.env.EXPECTED_PR_HEAD });
  const summary = [
    '## CI scope', '', `Mode: ${plan.mode}; comparison: ${plan.base} → ${plan.head}; tree: ${plan.tree}`,
    `${plan.reason}; selection: ${plan.kind}`,
    plan.docsOnly ? 'Docs only: diff check + relative links.' : 'Core: diff check, typecheck, lint, unit, integration, build.',
    ...plan.files.map(file => `- ${JSON.stringify(file)}`),
  ].join('\n') + '\n';
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `base=${plan.base}\ndocs_only=${plan.docsOnly}\ndocs_check=${plan.docsCheck}\nmode=${plan.mode}\nselection=${plan.kind}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  if (command !== 'scope') runFeedback(plan);
}

if (require.main === module) runCli();
module.exports = { isDocsOnly, comparisonBase, changedFiles, checkDocs, checkPlanDocs, validationPlan, sourceInspectionTests };
