const { execFileSync, spawnSync } = require('node:child_process');
const { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } = require('node:fs');
const path = require('node:path');
const { totalmem } = require('node:os');
const root = path.resolve(__dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const checks = ['renderer-types', 'electron-types', 'lint', 'build'];
const suites = ['unit', 'integration'];

function matrixPlan(layout) {
  const result = [];
  const group = (id, commands) => result.push({ id, commands });
  const addShards = (suite, count) => {
    for (let index = 1; index <= count; index++) group(`${suite}-${index}`, [`${suite}:${index}/${count}`]);
  };
  switch (String(layout)) {
    case '1':
      group('serial', [...checks.slice(0, 3), 'unit:1/1', 'integration:1/1', 'build']); break;
    case '4':
      group('static-build', checks); addShards('unit', 2); addShards('integration', 1); break;
    case '8':
      group('types', checks.slice(0, 2)); group('lint-build', checks.slice(2)); addShards('unit', 4); addShards('integration', 2); break;
    case '16':
      for (const check of checks) group(check, [check]);
      addShards('unit', 8); addShards('integration', 4); break;
    default: throw Error(`Unsupported CI layout: ${layout}`);
  }
  return result;
}

function summarizeReceipts(layout, candidate, receipts, readProblems = [], jobStatuses = []) {
  const expected = matrixPlan(layout);
  const problems = [...readProblems], tasks = [];
  const manifests = {}, observed = { unit: [], integration: [] };
  const counts = { unit: { passed: 0, skipped: 0 }, integration: { passed: 0, skipped: 0 } };
  const skips = [], caseIds = new Set();
  let elapsedMs = 0;
  const expectedIds = new Set(expected.map(task => task.id));
  const label = value => typeof value === 'string' ? value : 'unknown';
  const validFiles = value => Array.isArray(value) && value.length > 0 && value.every(file =>
    typeof file === 'string' && file.startsWith('tests/') && !file.split('/').includes('..') && !/[\\\0\r\n]/.test(file));
  for (const receipt of receipts) if (!expectedIds.has(receipt?.id)) problems.push(`Unexpected or malformed matrix receipt: ${label(receipt?.id)}`);
  for (const task of expected) {
    const matches = receipts.filter(r => r?.id === task.id);
    const taskStatus = { id: task.id, status: 'success', checks: [] };
    const actual = jobStatuses.filter(job => job?.name === `CI / ${task.id}`);
    if (actual.length === 1) taskStatus.jobConclusion = actual[0].conclusion ?? actual[0].status ?? 'unknown';
    tasks.push(taskStatus);
    if (matches.length !== 1) {
      taskStatus.status = matches.length ? 'invalid' : 'missing';
      problems.push(`${matches.length ? 'Duplicated' : 'Missing'} matrix receipt: ${task.id}`);
      taskStatus.checks = task.commands.map(command => ({ command, status: 'missing' }));
      continue;
    }
    const receipt = matches[0];
    if (receipt.candidate !== candidate || receipt.platform !== 'win32' || !Array.isArray(receipt.results) ||
        !Number.isFinite(receipt.elapsedMs) || receipt.elapsedMs < 0) {
      taskStatus.status = 'invalid';
      problems.push(`Invalid receipt: ${task.id}`);
      taskStatus.checks = task.commands.map(command => ({ command, status: 'unverified' }));
      continue;
    }
    elapsedMs += receipt.elapsedMs;
    for (const result of receipt.results) {
      if (!task.commands.includes(result?.command)) {
        taskStatus.status = 'invalid';
        problems.push(`Unexpected check in ${task.id}: ${label(result?.command)}`);
      }
    }
    for (const command of task.commands) {
      const matches = receipt.results.filter(r => r?.command === command);
      const result = matches[0];
      const check = { command, status: result?.status ?? 'missing' };
      taskStatus.checks.push(check);
      if (matches.length !== 1 || result.status !== 'success') {
        check.status = matches.length > 1 ? 'invalid' : matches.length === 0 ? 'missing' :
          ['failure','cancelled','skipped'].includes(result.status) ? result.status : 'invalid';
        taskStatus.status = 'incomplete';
        if (result?.error) check.error = result.error;
        if (result?.diagnostic) check.diagnostic = result.diagnostic;
        problems.push(`${matches.length > 1 ? 'Duplicated' : 'Missing or failed'} check: ${command} (${check.status})`);
        continue;
      }
      try {
        const match = /^(unit|integration):(\d+)\/(\d+)$/.exec(command);
        if (!match) continue;
        const [, suite, index] = match;
        if (!validFiles(result.files)) throw Error(`No verified test files: ${command}`);
        if (index === '1' && !validFiles(result.manifest)) throw Error(`No expected file manifest: ${suite}`);
        const validated = verifyCaseCoverage(result.cases, result.files);
        if (result.passed !== validated.passed || result.skipped !== validated.skipped) throw Error(`Case totals disagree: ${command}`);
        const keys = result.cases.map(row => `${suite}:${row.id}`);
        if (keys.some(key => caseIds.has(key))) throw Error(`Duplicated case coverage: ${command}`);
        for (const key of keys) caseIds.add(key);
        if (index === '1') manifests[suite] = result.manifest;
        observed[suite].push(...result.files);
        counts[suite].passed += validated.passed;
        counts[suite].skipped += validated.skipped;
        skips.push(...validated.skips.map(item => `${suite}: ${item}`));
        check.files = result.files.length;
        check.passed = validated.passed;
        check.skipped = validated.skipped;
      } catch (error) {
        check.status = 'invalid'; check.error = error.message;
        taskStatus.status = 'incomplete';
        problems.push(error.message);
      }
    }
  }
  for (const suite of suites) {
    if (!counts[suite].passed) problems.push(`No required ${suite} cases executed; complete coverage unavailable`);
    const manifest = manifests[suite];
    const files = observed[suite];
    const sortedManifest = manifest ? [...manifest].sort() : [];
    if (!manifest || new Set(manifest).size !== manifest.length || new Set(files).size !== files.length ||
      files.length !== manifest.length || [...files].sort().some((file, index) => file !== sortedManifest[index])) {
      problems.push(`Missing or duplicated ${suite} file coverage`);
    }
  }
  return { complete: problems.length === 0, problems, tasks, counts, skips,
    files: Object.fromEntries(suites.map(suite => [suite, observed[suite].length])),
    expectedFiles: Object.fromEntries(suites.map(suite => [suite, manifests[suite]?.length ?? null])),
    executionMinutes: elapsedMs / 60000 };
}

function verifyReceipts(layout, candidate, receipts) {
  const summary = summarizeReceipts(layout, candidate, receipts);
  if (!summary.complete) throw Error(summary.problems.join('\n'));
  return summary;
}

function pnpm(args, capture = false, extraEnv = {}) {
  // Invoked through pnpm run, using the actual package manager JS entry rather
  // than a shell interpolation (also works with Windows .cmd launchers).
  const manager = process.env.npm_execpath;
  if (!manager) throw Error('Run via pnpm ci:matrix-job');
  const jsEntry = /\.(?:c|m)?js$/i.test(manager);
  const result = spawnSync(jsEntry ? process.execPath : manager, jsEntry ? [manager, ...args] : args, {
    cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`pnpm ${args.join(' ')} exited ${result.status ?? 'on signal'}`);
  return result.stdout;
}

function relativeTest(file) {
  const normalized = path.relative(root, file).replaceAll('\\', '/');
  if (!normalized.startsWith('tests/') || normalized.includes('../')) throw Error('Unexpected test result path');
  return normalized;
}

// Required cases are the actual Vitest collection for this config, platform,
// and invocation. Capture before execution, never infer from pass/skip counts.
// A declared skip or todo is non-selected, not an executed case; Vitest does
// not expose skipIf's predicate, so absent notes remain explicitly unknown.
function verifyCaseCoverage(cases, files) {
  if (!Array.isArray(cases) || !cases.length) throw Error('Missing case coverage evidence');
  const ids = new Set(), coveredFiles = new Set(), skips = [];
  let passed = 0, todo = 0;
  for (const row of cases) {
    if (!row?.id || typeof row.name !== 'string' || !Array.isArray(row.titlePath) || !row.titlePath.length || row.titlePath.some(title => typeof title !== 'string') || !files.includes(row.file) ||
        ids.has(row.id)) throw Error('Missing, invalid or duplicated case identity');
    ids.add(row.id);
    coveredFiles.add(row.file);
    if (row.mode === 'run' && row.state === 'passed') passed++;
    else if ((row.mode === 'skip' || row.mode === 'todo') && row.state === 'skipped') {
      if (row.mode === 'todo') todo++;
      skips.push(`${row.file}: ${row.name} [${row.mode === 'todo' ? 'todo' : 'declared skip'}; reason: ${row.reason ?? 'not supplied by Vitest'}]`);
    } else throw Error(`Required or unexpected case not executed: ${row.file}: ${row.name} (${row.mode} → ${row.state}; ${row.reason ?? 'no reason supplied'})`);
  }
  if (files.some(file => !coveredFiles.has(file))) throw Error('Missing case evidence for a test file');
  return { passed, skipped: skips.length, todo, skips };
}

function testReport(data, evidence) {
  if (!data.success || data.numFailedTests !== 0 || data.numFailedTestSuites !== 0 || !Array.isArray(data.testResults) || !data.testResults.length) throw Error('Invalid or empty test report');
  if (!Array.isArray(evidence?.collected) || !Array.isArray(evidence?.completed)) throw Error('Missing native case evidence');
  const files = [], countsByFile = new Map(), assertionKeys = new Map();
  for (const file of data.testResults) {
    if (file.status !== 'passed' || !Array.isArray(file.assertionResults) || !file.assertionResults.length) throw Error('Incomplete test file report');
    const name = relativeTest(file.name);
    files.push(name);
    const counts = { passed: 0, skipped: 0, todo: 0 }, keys = [];
    for (const assertion of file.assertionResults) {
      if (assertion.status === 'passed' || assertion.status === 'skipped' || assertion.status === 'todo') counts[assertion.status]++;
      else throw Error(`Incomplete or failed test: ${assertion.fullName} (${assertion.status})`);
      if (!Array.isArray(assertion.ancestorTitles) || typeof assertion.title !== 'string') throw Error('Missing JSON case identity');
      keys.push(JSON.stringify([[...assertion.ancestorTitles, assertion.title], assertion.status]));
    }
    countsByFile.set(name, counts);
    assertionKeys.set(name, keys.sort());
  }
  const completed = new Map(evidence.completed.map(test => [test.id, test]));
  if (completed.size !== evidence.completed.length || completed.size !== evidence.collected.length) throw Error('Missing or duplicate native case results');
  const cases = evidence.collected.map(test => {
    const result = completed.get(test.id);
    if (!result || result.file !== test.file || result.name !== test.name || JSON.stringify(result.titlePath) !== JSON.stringify(test.titlePath)) throw Error(`Missing or mismatched required case: ${test.file}: ${test.name}`);
    return { ...test, state: result.state, reason: result.reason ?? null };
  });
  const validated = verifyCaseCoverage(cases, files);
  for (const file of files) {
    const fileCases = cases.filter(row => row.file === file);
    const observed = verifyCaseCoverage(fileCases, [file]);
    const keys = fileCases.map(row => JSON.stringify([row.titlePath, row.mode === 'todo' ? 'todo' : row.state])).sort();
    if (JSON.stringify(keys) !== JSON.stringify(assertionKeys.get(file))) throw Error(`Case identities/statuses disagree with JSON report: ${file}`);
    const expected = countsByFile.get(file);
    if (observed.passed !== expected.passed || observed.skipped !== expected.skipped + expected.todo || observed.todo !== expected.todo) {
      throw Error(`Case results do not agree with JSON report: ${file}`);
    }
  }
  if (data.numTotalTests !== validated.passed + validated.skipped || data.numPassedTests !== validated.passed ||
      data.numPendingTests + data.numTodoTests !== validated.skipped) throw Error('Test report totals do not agree with executed assertions');
  return { files, cases, ...validated };
}

function failedTestDiagnostic(report) {
  try {
    const data = JSON.parse(readFileSync(report, 'utf8'));
    if (!Array.isArray(data.testResults)) return { report: 'invalid' };
    const failures = data.testResults.flatMap(file => {
      const name = relativeTest(file.name);
      const cases = (file.assertionResults ?? []).filter(test => !['passed', 'skipped', 'todo'].includes(test.status))
        .map(test => ({ file: name, name: test.fullName, status: test.status,
          message: test.failureMessages?.[0]?.slice(0, 500) ?? null }));
      if (file.status === 'failed' && !cases.length) cases.push({ file: name, name: null, status: 'failed', message: file.message?.slice(0, 500) ?? null });
      return cases;
    });
    return { report: 'available', files: data.testResults.length,
      passed: data.numPassedTests ?? null, skipped: data.numPendingTests ?? null,
      failed: data.numFailedTests ?? null, failures };
  } catch (error) { return { report: error.code === 'ENOENT' ? 'missing' : 'invalid' }; }
}

function rendererTypeHeapEnv(env, memoryBytes) {
  // Only the dedicated hosted renderer check uses this budget. Preserve a
  // caller's explicit heap setting and reuse the existing Windows key casing.
  const keys = Object.keys(env).filter(key => key.toUpperCase() === 'NODE_OPTIONS');
  if (keys.length > 1) return {};
  const key = keys[0] || 'NODE_OPTIONS';
  const options = env[key] || '';
  if (/--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:[=\s"']|$)/i.test(options)) return {};
  const heapMiB = Math.min(6144, Math.floor(memoryBytes / 1024 ** 2) - 2048);
  if (!Number.isFinite(heapMiB) || heapMiB <= 4096) return {};
  return { [key]: `${options ? options + ' ' : ''}--max-old-space-size=${heapMiB}` };
}

function runCheck(command, out, dedicatedRenderer) {
  if (command === 'renderer-types') pnpm(['exec', 'tsc', '--noEmit'], false,
    dedicatedRenderer ? rendererTypeHeapEnv(process.env, totalmem()) : {});
  else if (command === 'electron-types') pnpm(['exec', 'tsc', '-p', 'tsconfig.electron.json', '--noEmit']);
  else if (command === 'lint') pnpm(['lint']);
  else if (command === 'build') {
    pnpm(['build:renderer']); pnpm(['build:electron']);
    for (const file of ['dist/renderer/index.html', 'dist/renderer/hidden.html', 'dist/renderer/fla-parser.html', 'dist/renderer/fla-static-snapshot.html',
      'dist-electron/main/index.js', ...['index', 'hidden', 'fla-parser', 'fla-static-snapshot', 'rehearsal-player'].map(name => `dist-electron/preload/${name}.js`)]) {
      if (!existsSync(path.join(root, file))) throw Error(`Missing build output: ${file}`);
    }
  } else {
    const [, suite, index, count] = /^(unit|integration):(\d+)\/(\d+)$/.exec(command) || [];
    if (!suite) throw Error(`Unknown check: ${command}`);
    const config = suite === 'integration' ? ['--config', 'vitest.integration.config.ts'] : [];
    const manifest = index === '1' ? JSON.parse(pnpm(['exec', 'vitest', 'list', '--filesOnly', '--json', ...config], true)).map(t => relativeTest(t.file)) : undefined;
    const report = path.join(out, `${suite}-${index}.report.json`);
    const caseReport = path.join(out, `${suite}-${index}.cases.json`);
    try {
      pnpm(['exec', 'vitest', 'run', ...config, `--shard=${index}/${count}`, '--maxWorkers=2', '--reporter=default', '--reporter=json',
        '--reporter=./scripts/ci-case-reporter.mjs', `--outputFile.json=${report}`], false, { CI_CASE_RECEIPT: caseReport });
      const data = JSON.parse(readFileSync(report, 'utf8'));
      return { manifest, ...testReport(data, JSON.parse(readFileSync(caseReport, 'utf8'))) };
    } catch (error) {
      // Keep the primary exit/coverage error. A missing or corrupt report is
      // separate diagnostic information, never a second exception.
      error.diagnostic = failedTestDiagnostic(report);
      throw error;
    }
  }
  return {};
}

function execute(layout, id, out, candidate) {
  const task = matrixPlan(layout).find(t => t.id === id);
  if (!task || git('rev-parse', 'HEAD') !== candidate) throw Error('Matrix task or candidate does not match plan');
  mkdirSync(out, { recursive: true });
  const start = Date.now(), results = [];
  const dedicatedRenderer = String(layout) === '16' && id === 'renderer-types' &&
    process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true';
  for (const command of task.commands) {
    const begin = Date.now();
    try { results.push({ command, status: 'success', ...runCheck(command, out, dedicatedRenderer), elapsedMs: Date.now() - begin }); }
    catch (error) { console.error(error); results.push({ command, status: 'failure', error: error.message, diagnostic: error.diagnostic, elapsedMs: Date.now() - begin }); }
  }
  const receipt = { id, candidate, platform: process.platform, elapsedMs: Date.now() - start, results };
  writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(receipt));
  if (results.some(r => r.status !== 'success')) process.exitCode = 1;
}

function loadReceipts(dir) {
  const receipts = [], problems = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (error) { return { receipts, problems: [`Receipt directory unavailable: ${error.code ?? 'unknown'}`] }; }
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    try { receipts.push(JSON.parse(readFileSync(path.join(dir, entry.name, 'receipt.json'), 'utf8'))); }
    catch (error) { problems.push(`Unreadable receipt ${entry.name}: ${error.code ?? 'invalid JSON'}`); }
  }
  return { receipts, problems };
}

function readJobStatuses(file) {
  if (!file || !existsSync(file)) return [];
  try { return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  catch { return []; } // supplemental evidence only; receipt checks still decide
}

function main() {
  const action = process.argv[2], layout = process.env.CI_LAYOUT || '16', candidate = process.env.CI_CANDIDATE || git('rev-parse', 'HEAD');
  if (action === 'plan') {
    const matrix = { include: matrixPlan(layout).map(({ id }) => ({ id })) };
    const output = `matrix=${JSON.stringify(matrix)}\nlayout=${layout}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
    console.log(output);
  } else if (action === 'run') execute(layout, process.env.CI_TASK, process.env.CI_RECEIPTS, candidate);
  else if (action === 'verify') {
    const loaded = loadReceipts(process.env.CI_RECEIPTS);
    const summary = summarizeReceipts(layout, candidate, loaded.receipts, loaded.problems, readJobStatuses(process.env.CI_JOB_STATUS));
    const message = `## Core CI: ${summary.complete ? 'complete coverage' : 'incomplete coverage'}\nCandidate: ${candidate}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`;
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message);
    if (!summary.complete) process.exitCode = 1;
  } else throw Error(`Unknown matrix command: ${action}`);
}

if (require.main === module) main();
module.exports = { matrixPlan, verifyReceipts, summarizeReceipts, loadReceipts, failedTestDiagnostic, testReport, verifyCaseCoverage, rendererTypeHeapEnv };
