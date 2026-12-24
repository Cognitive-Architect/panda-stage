const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync, appendFileSync, existsSync, lstatSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
function isDocsOnly(files) {
  return files.length > 0 && files.every(file => /^(?:(?:README|AGENTS|DESIGN)\.md|docs\/.+\.md)$/.test(file.replaceAll('\\', '/')));
}

function isMarkdown(file) { return /\.md$/i.test(file); }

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

function removedPaths(base, head, local = false) {
  const args = ['diff', '--name-only', '--diff-filter=D', '--no-renames', '-z'];
  const diff = execFileSync('git', [...args, base, ...(local ? [] : [head])], { cwd: root, encoding: 'utf8' });
  const staged = local ? execFileSync('git', [...args, '--cached', base], { cwd: root, encoding: 'utf8' }) : '';
  return [...new Set((diff + staged).split('\0').filter(Boolean))];
}
function checkDocs(base, head) {
  checkDocFiles(changedFiles(base, head), removedPaths(base, head));
}

// Route runs before package installation. Only resolve definitions used in prose.
function markdownTargets(text) {
  const prose = [], definitions = new Map();
  const label = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
  let fence = '';
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const wrapped = /^ {0,3}\[[^\]]+\]:\s*$/.test(line) && i + 1 < lines.length;
    const definition = /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/.exec(wrapped ? line + ' ' + lines[i + 1] : line);
    if (!definition) { prose.push(line); continue; }
    if (wrapped) i++;
    const key = label(definition[1]);
    if (!definitions.has(key)) definitions.set(key, definition[2] ?? definition[3]);
  }
  const body = prose.join('\n').replace(/(`+)[^`\n]*?\1/g, '');
  const targets = [];
  const references = body.replace(/\[[^[\]]*\]\(([^)\s]+)(?:\s+['"][^'"]*['"])?\)/g, (_, target) => {
    targets.push(target);
    return ' ';
  });
  for (const match of references.matchAll(/\[([^[\]]+)\](?:\[([^[\]]*)\])?/g)) {
    const target = definitions.get(label(match[2] || match[1]));
    if (target) targets.push(target);
  }
  return targets;
}

function checkDocFiles(files, deleted = []) {
  const errors = [];
  const changed = files.filter(file => isDocsOnly([file]));
  const removed = new Set([...deleted, ...files.filter(file => !existsSync(path.join(root, file)))].map(file => path.resolve(root, file)));
  // Removing/renaming a documentation target can break a link in an unchanged
  // document. Only check incoming links to these removed targets, not unrelated debt.
  const tracked = removed.size ? execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(isMarkdown) : [];
  for (const file of new Set([...changed, ...tracked, ...(removed.size ? files.filter(isMarkdown) : [])])) {
    if (deleted.includes(file) || !existsSync(path.join(root, file))) continue;
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const target of markdownTargets(text)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) continue;
      let targetPath;
      try { targetPath = decodeURIComponent(target.split('#', 1)[0]); }
      catch {
        if (changed.includes(file)) errors.push(`${file}: invalid link ${target}`);
        continue;
      }
      if (!targetPath) continue;
      const resolved = path.resolve(root, path.dirname(file), targetPath);
      if ((changed.includes(file) || removed.has(resolved)) && (removed.has(resolved) || (!resolved.startsWith(root + path.sep) && resolved !== root) || !existsSync(resolved))) errors.push(`${file}: invalid link ${target}`);
    }
  }
  if (errors.length) throw Error(errors.join('\n'));
}

function workingFiles(base) {
  const diff = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base], { cwd: root, encoding: 'utf8' });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' });
  const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z', base], { cwd: root, encoding: 'utf8' });
  return [...new Set((diff + staged + untracked).split('\0').filter(Boolean))];
}

// Only explicit, statically related TS/TSX paths qualify for early feedback.
// Global inputs, deleted files, runtime resources and unknown paths expand scope.
function eligibleFeedbackPath(file) {
  return isDocsOnly([file]) || (existsSync(path.join(root, file)) &&
    /^(src\/(?:renderer\/features|domain|shared)\/.*\.tsx?|tests\/(?:unit|contract|integration)\/.*\.test\.ts)$/.test(file));
}
function broadImpact(file) {
  return /^(src\/shared\/|src\/domain\/(?:models|services)\/)|(?:save|recover|ipc|media|export|audio|ffmpeg)/i.test(file);
}
function feedbackKind(files) {
  if (isDocsOnly(files)) return 'docs';
  const source = files.filter(file => !isDocsOnly([file]));
  if (!source.length || source.some(file => !existsSync(path.join(root, file)))) return 'full';
  if (source.some(file => !eligibleFeedbackPath(file))) return 'full';
  if (source.length > 40) return 'full'; // bound the early-feedback invocation, not final coverage
  return 'related';
}

// Expand the slice using explicit path/name references between changed
// files. This is a conservative hint, not proof of complete dependency coverage;
// native related tests and the cumulative plan remain authoritative.
function relatedEarlierFiles(sliceFiles, files) {
  const selected = new Set(sliceFiles);
  const source = files.filter(file => !isDocsOnly([file]));
  try {
    const contents = new Map([...new Set([...source, ...sliceFiles.filter(file => !isDocsOnly([file]))])].map(file => [file, readFileSync(path.join(root, file), 'utf8')]));
    const references = (from, to) => {
      const stem = path.basename(to).replace(/\.tsx?$/, '');
      return contents.get(from)?.includes(to) || contents.get(from)?.includes(stem);
    };
    // Walk explicit relative imports/re-exports through unchanged modules as
    // well. Routing runs before dependency install; do not require TypeScript.
    // This stays a conservative early hint, not authoritative compiler coverage.
    // A block comment ends at the first closing delimiter, even in a run of comments.
    const gap = /(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*\n)*/.source;
    const imports = new RegExp(String.raw`(?:\bfrom|\bimport|\b(?:require|import)${gap}\()${gap}['"]([^'"\n]+)['"]`, 'g');
    const deps = new Map();
    const localModule = (file, specifier) => {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      const stem = base.replace(/\.(?:m?js|cjs|jsx)$/, '');
      return [base, stem + '.ts', stem + '.tsx', stem + '.js', stem + '.jsx',
        ...['index.ts', 'index.tsx', 'index.js', 'index.jsx'].map(name => base + '/' + name)]
        .find(candidate => /^(?:src|tests)\//.test(candidate) && /\.[cm]?[jt]sx?$/.test(candidate) &&
          existsSync(path.join(root, candidate)) && lstatSync(path.join(root, candidate)).isFile());
    };
    const closure = file => {
      if (!deps.has(file)) {
        const seen = new Set([file]);
        const queue = [file];
        while (queue.length) {
          if (seen.size > 512) throw Error('Related module traversal is too broad');
          const current = queue.pop();
          const body = contents.get(current) ?? readFileSync(path.join(root, current), 'utf8');
          for (const match of body.matchAll(imports)) {
            if (!match[1].startsWith('.')) continue;
            const target = localModule(current, match[1]);
            if (!target) {
              // A transitive source graph we cannot resolve must not exclude
              // earlier possible dependencies when claiming related feedback.
              if (!/\.(?:json|css|svg|png|jpg|webp|woff2?|wasm)(?:\?|$)/i.test(match[1])) throw Error('Unresolved local module');
              continue;
            }
            if (seen.has(target)) continue;
            seen.add(target);
            queue.push(target);
          }
        }
        deps.set(file, seen);
      }
      return deps.get(file);
    };
    let changed = true;
    while (changed) {
      changed = false;
      for (const file of source) {
        if (!selected.has(file) && [...selected].some(other => !isDocsOnly([other]) &&
            (references(file, other) || references(other, file) || closure(file).has(other) || closure(other).has(file)))) {
          selected.add(file);
          changed = true;
        }
      }
    }
    return [...selected];
  } catch { return files; }
}

function validationPlan({ head, requested, sliceRequested, event, draft, local, force, expectedHead, cumulativeRangeKnown = true }) {
  const resolvedBase = resolveCommit(requested);
  const base = containedCommit(head, resolvedBase);
  const diffBase = base || diagnosticBase(head);
  const mode = local ? 'L1' : event === 'pull_request' && draft && !force ? 'L2' : 'L3';
  if (expectedHead && ((expectedHead !== head && !comparisonBase(head, expectedHead)) || (resolvedBase && !base))) throw Error('Checked-out candidate does not contain the declared PR head and base');
  const files = local ? workingFiles(diffBase) : changedFiles(diffBase, head);
  const full = force || event === 'workflow_dispatch' || event === 'push' || event === 'merge_group' || !base;
  const deleted = removedPaths(diffBase, head, local);
  const kind = full || deleted.some(file => !isDocsOnly([file])) ? 'full' : feedbackKind(files);
  // The event's previous source head (or explicit local slice checkpoint)
  // must be an ancestor of the actual checkout and contain the cumulative base.
  // A rebase, force-push, moving base or global input invalidates narrowing.
  const sliceBase = comparisonBase(head, sliceRequested);
  const sliceTrusted = !full && (local || mode === 'L2') && sliceBase &&
    containedCommit(sliceBase, base) && (!expectedHead || containedCommit(expectedHead, sliceBase));
  const sliceFiles = sliceTrusted ? (local ? workingFiles(sliceBase) : changedFiles(sliceBase, head)) : files;
  const sliceDeleted = sliceTrusted ? removedPaths(sliceBase, head, local) : deleted;
  const globalChange = [...deleted, ...sliceDeleted].some(file => !isDocsOnly([file])) || files.some(file => !eligibleFeedbackPath(file) || broadImpact(file));
  // Earlier ordinary edits stay visible as pending; global/shared inputs need
  // the cumulative plan. Related tests execute against the actual candidate.
  const narrow = Boolean(sliceTrusted && !globalChange && sliceFiles.length);
  const selectedFiles = narrow ? relatedEarlierFiles(sliceFiles, files) : files;
  const feedback = { base: narrow ? sliceBase : diffBase, files: selectedFiles,
    kind: narrow ? feedbackKind(selectedFiles) : (sliceDeleted.some(file => !isDocsOnly([file])) ? 'full' : kind),
    reason: narrow ? 'Slice selection; cumulative coverage still pending' : 'Cumulative or expanded selection' };
  const pendingFiles = !cumulativeRangeKnown || !base ? null : feedback.kind === 'full' ? files : files.filter(file => !feedback.files.includes(file));
  return { mode, base: diffBase, cumulativeRangeKnown: Boolean(base && cumulativeRangeKnown), trustedDiff: Boolean(base), sourceHead: expectedHead || null, head, tree: git(['rev-parse', `${head}^{tree}`]),
    docsOnly: !full && isDocsOnly(files), docsCheck: Boolean(base) && (files.some(file => isDocsOnly([file])) || deleted.length > 0), kind, files, deleted, local,
    feedback, pendingFiles, reason: full ? (!base ? 'Unknown comparison; full verification required' : 'Full request or final main candidate') : 'Cumulative difference; no prior result reused' };
}

function emitReceipt(receipt) {
  console.log('CI feedback receipt: ' + JSON.stringify(receipt));
}

function runNodeTool(tool, args) {
  const command = ['node', path.join('node_modules', tool), ...args];
  const startedAt = new Date().toISOString();
  emitReceipt({ status: 'running', command, startedAt });
  const result = spawnSync(process.execPath, [path.join(root, 'node_modules', tool), ...args], { cwd: root, stdio: 'inherit' });
  const completedAt = new Date().toISOString();
  emitReceipt({ status: !result.error && result.status === 0 ? 'passed' : 'failed', command, startedAt, completedAt,
    exitCode: result.status, signal: result.signal ?? null, error: result.error?.message ?? null });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${tool} failed (status ${result.status ?? 'signal'}); rerun argv: ${JSON.stringify(command)}`);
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
  if (plan.docsCheck) checkDocFiles(plan.files, plan.deleted);
}

// Local results refer to actual workspace inputs, not just the HEAD tree.
// Snapshot only Git changes (including index) and untracked inputs; an unknown
// snapshot or a changed input invalidates a pass, never grants coverage.
function workspaceStamp() {
  try {
    const hash = createHash('sha256');
    hash.update(git(['rev-parse', 'HEAD']));
    for (const args of [['diff', '--binary', 'HEAD'], ['diff', '--cached', '--binary', 'HEAD']]) {
      hash.update(execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }));
    }
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const file of untracked.sort()) {
      const absolute = path.join(root, file);
      const stat = lstatSync(absolute);
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return null;
      hash.update(JSON.stringify([file, stat.mode, stat.size])).update(readFileSync(absolute));
    }
    return hash.digest('hex');
  } catch { return null; }
}

function stagedWorktreeConflict() {
  const names = args => execFileSync('git', [...args, '--name-only', '--no-renames', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const staged = new Set(names(['diff', '--cached']));
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const deleted = execFileSync('git', ['diff', '--cached', '--diff-filter=D', '--name-only', '--no-renames', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(file => file && existsSync(path.join(root, file)));
  return [...new Set([...names(['diff']), ...untracked, ...deleted])].filter(file => staged.has(file));
}

function runFeedback(plan, stamp) {
  const selection = plan.feedback;
  const identity = { base: plan.base, sourceHead: plan.sourceHead, head: plan.head, tree: plan.tree,
    sliceBase: selection.base, scope: selection.kind, selectedFiles: selection.files,
    pendingFiles: plan.pendingFiles, cumulativeRangeKnown: plan.cumulativeRangeKnown, cumulativePassed: false };
  const indexConflicts = plan.local ? stagedWorktreeConflict() : [];
  const startedAt = new Date().toISOString();
  let status = 'passed';
  try {
    if (plan.local) {
      for (const args of [['diff', '--check', plan.base], ['diff', '--cached', '--check', plan.base], ['diff', '--check']])
        execFileSync('git', args, { cwd: root, stdio: 'inherit' });
      // Git diff ignores untracked paths. Compare each new file against Git's
      // empty side without writing the real index; exit 1 is a clean difference.
      const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
      for (const file of untracked) {
        const result = spawnSync('git', ['diff', '--no-index', '--check', '--', '/dev/null', file], { cwd: root, stdio: 'inherit' });
        if (result.error || ![0, 1].includes(result.status)) throw result.error || Error(`Whitespace check failed: ${file}`);
      }
    } else execFileSync('git', ['diff', '--check', plan.base, plan.head], { cwd: root, stdio: 'inherit' });
    // Validate cumulative links even when a later slice changes only code.
    try { checkPlanDocs(plan); }
    catch (error) { console.error(error.message); process.exitCode = 1; status = 'failed'; }
    if (selection.kind === 'full') {
      console.log('No reduced selection claimed. Full CI required: pnpm ci:full');
      if (status !== 'failed') status = 'expanded';
      if (plan.local && !process.exitCode) process.exitCode = 2;
      return;
    }
    if (selection.kind === 'docs') return;
    const files = selection.files.filter(file => !isDocsOnly([file]));
    runNodeTool('eslint/bin/eslint.js', ['--', ...files]);
    const sources = files.filter(file => file.startsWith('src/'));
    const directTests = [...new Set([...files, ...sourceInspectionTests(sources)])];
    const broadIntegration = files.some(broadImpact);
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
  } catch (error) {
    status = 'failed';
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    if (plan.local && status === 'passed' && (!stamp || indexConflicts.length || workspaceStamp() !== stamp)) {
      status = 'pending';
      process.exitCode = 2;
      console.log('Workspace changed, differs from the staged candidate, or could not be identified; repeat feedback at a stable checkpoint.');
    }
    emitReceipt({ ...identity, status, workspaceStamp: stamp, indexConflicts, startedAt, completedAt: new Date().toISOString(),
      remaining: 'Applicable cumulative Core/Final checks are independent' });
  }
}

function runCli() {
  const command = process.argv[2];
  const local = command === 'local';
  const head = git(['rev-parse', '--verify', '--end-of-options', `${process.env.HEAD_SHA || 'HEAD'}^{commit}`]);
  if (local && head !== git(['rev-parse', 'HEAD'])) throw Error('Local HEAD_SHA must refer to the checked-out HEAD');
  const requested = process.env.BASE_SHA || (local ? process.env.SLICE_BASE_SHA || 'HEAD' : '');
  if (command === 'check-docs') {
    const base = comparisonBase(head, requested);
    if (!base) throw Error('Cannot claim documentation validation without a reliable comparison');
    checkDocs(base, head); return;
  }
  if (!['scope', 'feedback', 'local'].includes(command)) throw Error(`Unknown command: ${command}`);
  const stamp = local ? workspaceStamp() : null;
  const plan = validationPlan({ head, requested, event: process.env.CI_EVENT, draft: process.env.PR_DRAFT === 'true',
    local, cumulativeRangeKnown: !local || Boolean(process.env.BASE_SHA), sliceRequested: process.env.SLICE_BASE_SHA, force: process.env.CI_FORCE_FULL === 'true', expectedHead: process.env.EXPECTED_PR_HEAD });
  const summary = [
    '## CI scope', '', `Mode: ${plan.mode}; comparison: ${plan.base} → ${plan.head}; tree: ${plan.tree}`,
    `${plan.reason}; selection: ${plan.feedback.kind}`,
    `Feedback comparison: ${plan.feedback.base}; ${plan.feedback.reason}; cumulative selection: ${plan.kind}; pending paths: ${plan.pendingFiles?.length ?? 'unknown (supply BASE_SHA)'}`,
    plan.docsOnly ? 'Docs only: diff check + relative links.' : 'Core: diff check, typecheck, lint, unit, integration, build.',
    ...plan.files.map(file => `- ${JSON.stringify(file)}`),
  ].join('\n') + '\n';
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `base=${plan.base}\ndocs_only=${plan.docsOnly}\ndocs_check=${plan.docsCheck}\nmode=${plan.mode}\nselection=${plan.feedback.kind}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  if (command !== 'scope') runFeedback(plan, local && head !== git(['rev-parse', 'HEAD']) ? null : stamp);
}

if (require.main === module) runCli();
module.exports = { isDocsOnly, comparisonBase, changedFiles, checkDocs, checkPlanDocs, validationPlan, sourceInspectionTests };
