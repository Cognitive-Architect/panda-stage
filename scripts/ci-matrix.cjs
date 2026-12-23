const { execFileSync, spawnSync } = require('node:child_process');
const { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } = require('node:fs');
const path = require('node:path');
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

function verifyReceipts(layout, candidate, receipts) {
  const expected = matrixPlan(layout);
  if (receipts.length !== expected.length || new Set(receipts.map(r => r.id)).size !== expected.length) throw Error('Missing or duplicated matrix receipt');
  const manifests = {};
  const observed = { unit: [], integration: [] };
  const counts = { unit: { passed: 0, skipped: 0 }, integration: { passed: 0, skipped: 0 } };
  const skips = [], caseIds = new Set();
  let elapsedMs = 0;
  for (const task of expected) {
    const receipt = receipts.find(r => r.id === task.id);
    if (!receipt || receipt.candidate !== candidate || receipt.platform !== 'win32' || receipt.results.length !== task.commands.length) throw Error(`Invalid receipt: ${task.id}`);
    elapsedMs += receipt.elapsedMs;
    for (const command of task.commands) {
      const result = receipt.results.find(r => r.command === command);
      if (!result || result.status !== 'success') throw Error(`Missing or failed check: ${command}`);
      const match = /^(unit|integration):(\d+)\/(\d+)$/.exec(command);
      if (!match) continue;
      const [, suite, index] = match;
      if (!Array.isArray(result.files) || !result.files.length) throw Error(`No verified test files: ${command}`);
      if (index === '1') {
        if (!Array.isArray(result.manifest) || !result.manifest.length) throw Error(`No expected file manifest: ${suite}`);
        manifests[suite] = result.manifest;
      }
      const validated = verifyCaseCoverage(result.cases, result.files);
      if (result.passed !== validated.passed || result.skipped !== validated.skipped) throw Error(`Case totals disagree: ${command}`);
      for (const row of result.cases) {
        const key = `${suite}:${row.id}`;
        if (caseIds.has(key)) throw Error(`Duplicated case coverage: ${row.file}: ${row.name}`);
        caseIds.add(key);
      }
      observed[suite].push(...result.files);
      counts[suite].passed += validated.passed;
      counts[suite].skipped += validated.skipped;
      skips.push(...validated.skips.map(item => `${suite}: ${item}`));
    }
  }
  for (const suite of suites) {
    if (!counts[suite].passed) throw Error(`No required ${suite} cases executed; complete coverage unavailable`);
    const manifest = manifests[suite];
    const files = observed[suite];
    if (!manifest || new Set(manifest).size !== manifest.length || new Set(files).size !== files.length ||
      files.length !== manifest.length || [...files].sort().join('\n') !== [...manifest].sort().join('\n')) {
      throw Error(`Missing or duplicated ${suite} file coverage`);
    }
  }
  return { counts, skips, files: Object.fromEntries(suites.map(suite => [suite, observed[suite].length])), executionMinutes: elapsedMs / 60000 };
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

function runCheck(command, out) {
  if (command === 'renderer-types') pnpm(['exec', 'tsc', '--noEmit']);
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
    pnpm(['exec', 'vitest', 'run', ...config, `--shard=${index}/${count}`, '--maxWorkers=2', '--reporter=default', '--reporter=json',
      '--reporter=./scripts/ci-case-reporter.mjs', `--outputFile.json=${report}`], false, { CI_CASE_RECEIPT: caseReport });
    const data = JSON.parse(readFileSync(report, 'utf8'));
    return { manifest, ...testReport(data, JSON.parse(readFileSync(caseReport, 'utf8'))) };
  }
  return {};
}

function execute(layout, id, out, candidate) {
  const task = matrixPlan(layout).find(t => t.id === id);
  if (!task || git('rev-parse', 'HEAD') !== candidate) throw Error('Matrix task or candidate does not match plan');
  mkdirSync(out, { recursive: true });
  const start = Date.now(), results = [];
  for (const command of task.commands) {
    const begin = Date.now();
    try { results.push({ command, status: 'success', ...runCheck(command, out), elapsedMs: Date.now() - begin }); }
    catch (error) { console.error(error); results.push({ command, status: 'failure', elapsedMs: Date.now() - begin }); }
  }
  const receipt = { id, candidate, platform: process.platform, elapsedMs: Date.now() - start, results };
  writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(receipt));
  if (results.some(r => r.status !== 'success')) process.exitCode = 1;
}

function loadReceipts(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry =>
    JSON.parse(readFileSync(path.join(dir, entry.name, 'receipt.json'), 'utf8')));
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
    const summary = verifyReceipts(layout, candidate, loadReceipts(process.env.CI_RECEIPTS));
    const message = `## Core CI: complete coverage\nCandidate: ${candidate}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`;
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message);
  } else throw Error(`Unknown matrix command: ${action}`);
}

if (require.main === module) main();
module.exports = { matrixPlan, verifyReceipts, testReport, verifyCaseCoverage };
