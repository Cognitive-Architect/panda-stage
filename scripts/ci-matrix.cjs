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
  const skips = [];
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
      observed[suite].push(...result.files);
      counts[suite].passed += result.passed;
      counts[suite].skipped += result.skipped;
      skips.push(...result.skips.map(item => `${suite}: ${item}`));
    }
  }
  for (const suite of suites) {
    const manifest = manifests[suite];
    const files = observed[suite];
    if (!manifest || new Set(manifest).size !== manifest.length || new Set(files).size !== files.length ||
      files.length !== manifest.length || [...files].sort().join('\n') !== [...manifest].sort().join('\n')) {
      throw Error(`Missing or duplicated ${suite} file coverage`);
    }
  }
  return { counts, skips, files: Object.fromEntries(suites.map(suite => [suite, observed[suite].length])), executionMinutes: elapsedMs / 60000 };
}

function pnpm(args, capture = false) {
  // Invoked through pnpm run, using the actual package manager JS entry rather
  // than a shell interpolation (also works with Windows .cmd launchers).
  const manager = process.env.npm_execpath;
  if (!manager) throw Error('Run via pnpm ci:matrix-job');
  const jsEntry = /\.(?:c|m)?js$/i.test(manager);
  const result = spawnSync(jsEntry ? process.execPath : manager, jsEntry ? [manager, ...args] : args, {
    cwd: root, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', maxBuffer: 16 * 1024 * 1024,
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

function testReport(data) {
  if (!data.success || data.numFailedTests !== 0 || data.numFailedTestSuites !== 0 || !Array.isArray(data.testResults) || !data.testResults.length) throw Error('Invalid or empty test report');
  const files = [], skips = [];
  let passed = 0;
  for (const file of data.testResults) {
    if (file.status !== 'passed' || !Array.isArray(file.assertionResults) || !file.assertionResults.length) throw Error('Incomplete test file report');
    files.push(relativeTest(file.name));
    for (const assertion of file.assertionResults) {
      if (assertion.status === 'passed') passed++;
      else if (assertion.status === 'skipped' || assertion.status === 'todo') skips.push(`${relativeTest(file.name)}: ${assertion.fullName}`);
      else throw Error(`Incomplete or failed test: ${assertion.fullName} (${assertion.status})`);
    }
  }
  if (data.numTotalTests !== passed + skips.length || data.numPassedTests !== passed ||
      data.numPendingTests + data.numTodoTests !== skips.length) throw Error('Test report totals do not agree with executed assertions');
  return { files, passed, skipped: skips.length, skips };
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
    pnpm(['exec', 'vitest', 'run', ...config, `--shard=${index}/${count}`, '--maxWorkers=2', '--reporter=default', '--reporter=json', `--outputFile.json=${report}`]);
    const data = JSON.parse(readFileSync(report, 'utf8'));
    return { manifest, ...testReport(data) };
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
module.exports = { matrixPlan, verifyReceipts, testReport };
