import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { matrixPlan, verifyReceipts, summarizeReceipts, loadReceipts, testReport, failedTestDiagnostic, rendererTypeHeapEnv } = require('../../scripts/ci-matrix.cjs');
type Task = { id: string; commands: string[] };
const candidate = 'test-candidate';

function receipts(layout: string) {
  return (matrixPlan(layout) as Task[]).map(task => ({
    id: task.id, candidate, platform: 'win32', elapsedMs: 1000,
    results: task.commands.map(command => {
      const match = /^(unit|integration):(\d+)\/(\d+)$/.exec(command);
      if (!match) return { command, status: 'success' };
      const [, suite, i, n] = match;
      const files = Array.from({ length: Number(n) }, (_, index) => `tests/${suite}/test-${index + 1}.test.ts`);
      return {
        command, status: 'success', files: [files[Number(i) - 1]!],
        manifest: i === '1' ? files : undefined, passed: 1, skipped: 0, skips: [] as string[],
        cases: [{ id: command, file: files[Number(i) - 1]!, name: 'fixture', titlePath: ['fixture'], mode: 'run', state: 'passed', reason: null }],
      };
    }),
  }));
}

describe('Flash CI complete-check contract (FC06–FC09)', () => {
  it.each(['1', '4', '8', '16'])('preserves all checks with %s parallel tasks', (layout) => {
    const plan = matrixPlan(layout) as Task[];
    expect(plan).toHaveLength(Number(layout));
    const commands = plan.flatMap(t => t.commands);
    for (const check of ['renderer-types', 'electron-types', 'lint', 'build']) {
      expect(commands.filter(c => c === check)).toHaveLength(1);
    }
    for (const suite of ['unit', 'integration']) {
      const group = commands.filter(c => c.startsWith(suite + ':'));
      expect(group.sort()).toEqual(Array.from({ length: group.length }, (_, index) => `${suite}:${index + 1}/${group.length}`).sort());
    }
    const summary = verifyReceipts(layout, candidate, receipts(layout));
    expect(summary.files.unit + summary.files.integration).toBe(commands.length - 4);
  });

  it('does not mistake missing, cancelled, failed, or stale jobs for complete', () => {
    const good = receipts('4');
    expect(() => verifyReceipts('4', candidate, good.slice(1))).toThrow(/missing/i);
    expect(() => verifyReceipts('4', candidate, [...good.slice(1), good[1]!])).toThrow(/duplicated/i);
    for (const status of ['failure', 'cancelled', 'skipped']) {
      const bad = receipts('4');
      bad[0]!.results[0]!.status = status;
      expect(() => verifyReceipts('4', candidate, bad)).toThrow(/failed check/);
    }
    const stale = receipts('4');
    stale[0]!.candidate = 'older-candidate';
    expect(() => verifyReceipts('4', candidate, stale)).toThrow(/invalid receipt/i);
  });

  it('rejects same-count coverage where a test is omitted and another runs twice', () => {
    const bad = receipts('4');
    const first = bad.find(r => r.id === 'unit-1')!;
    const second = bad.find(r => r.id === 'unit-2')!;
    second.results[0]!.files = first.results[0]!.files;
    second.results[0]!.cases = second.results[0]!.cases!.map(row => ({ ...row, file: first.results[0]!.files![0]! }));
    expect(() => verifyReceipts('4', candidate, bad)).toThrow(/duplicated unit file/);
    const empty = receipts('4');
    empty.find(r => r.id === 'unit-1')!.results[0]!.files = [];
    expect(() => verifyReceipts('4', candidate, empty)).toThrow(/no verified test files/i);
  });
});

it('bounds the dedicated renderer heap while retaining caller Node options and Windows key casing', () => {
  const GiB = 1024 ** 3;
  expect(rendererTypeHeapEnv({}, 16 * GiB)).toEqual({ NODE_OPTIONS: '--max-old-space-size=6144' });
  expect(rendererTypeHeapEnv({ Node_Options: '--enable-source-maps' }, 7 * GiB))
    .toEqual({ Node_Options: '--enable-source-maps --max-old-space-size=5120' });
  expect(rendererTypeHeapEnv({ node_options: '--max_old_space_size 4608 --enable-source-maps' }, 16 * GiB)).toEqual({});
  expect(rendererTypeHeapEnv({ NODE_OPTIONS: '--max-old-space-size-percentage=60' }, 16 * GiB)).toEqual({});
  expect(rendererTypeHeapEnv({ NODE_OPTIONS: '', node_options: '--enable-source-maps' }, 16 * GiB)).toEqual({});
  expect(rendererTypeHeapEnv({}, 6 * GiB)).toEqual({});
});

const sampleFile = 'tests/unit/example.test.ts';
const caseRow = (id: string, mode: string, state: string) => ({
  id, file: sampleFile, name: id, titlePath: [id], mode, state, reason: null,
});
const sampleReport = (statuses: string[]) => ({
  success: true, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: statuses.length,
  numPassedTests: statuses.filter(s => s === 'passed').length,
  numPendingTests: statuses.filter(s => s === 'skipped' || s === 'pending').length,
  numTodoTests: statuses.filter(s => s === 'todo').length,
  testResults: [{ name: process.cwd() + '/' + sampleFile, status: 'passed',
    assertionResults: statuses.map((status, i) => ({ status, fullName: String(i), title: String(i), ancestorTitles: [] })) }],
});
const evidence = (collected: ReturnType<typeof caseRow>[], completed = collected) => ({ collected, completed });

it('rejects unfinished Vitest assertions even if the JSON reporter claims success', () => {
  expect(() => testReport(sampleReport(['pending']), evidence([caseRow('0', 'run', 'pending')]))).toThrow(/incomplete or failed/i);
});
it('retains collection-declared platform skips and explicit todos, but not unselected required cases', () => {
  const cases = [caseRow('0', 'run', 'passed'), caseRow('1', 'skip', 'skipped'), caseRow('2', 'todo', 'skipped')];
  const report = testReport(sampleReport(['passed', 'skipped', 'todo']), evidence(cases));
  expect(report).toMatchObject({ passed: 1, skipped: 2, todo: 1 });
  expect(report.skips[0]).toContain('not supplied by Vitest');
  expect(() => testReport(sampleReport(['passed', 'skipped', 'todo']),
    evidence(cases, [caseRow('0', 'run', 'skipped'), caseRow('1', 'skip', 'passed'), cases[2]!]))).toThrow(/required or unexpected/i);
  expect(() => testReport(sampleReport(['passed', 'skipped', 'todo']),
    evidence(cases, [caseRow('other', 'run', 'passed'), cases[1]!, cases[2]!]))).toThrow(/missing or mismatched/i);
  expect(() => testReport(sampleReport(['skipped', 'passed', 'todo']), evidence(cases))).toThrow(/identities\/statuses disagree/i);
  expect(() => testReport(sampleReport(['passed', 'skipped', 'todo']), undefined)).toThrow(/missing native case/i);
});
it('allows a legitimately skipped shard but rejects a full required suite with no executed cases', () => {
  const items = receipts('4');
  const first = items.find(r => r.id === 'unit-1')!.results[0]!;
  first.cases = first.cases!.map(row => ({ ...row, mode: 'skip', state: 'skipped' }));
  first.passed = 0; first.skipped = 1; first.skips = ['declared conditional'];
  expect(verifyReceipts('4', candidate, items).counts.unit).toEqual({ passed: 1, skipped: 1 });
  const second = items.find(r => r.id === 'unit-2')!.results[0]!;
  second.cases = second.cases!.map(row => ({ ...row, mode: 'skip', state: 'skipped' }));
  second.passed = 0; second.skipped = 1; second.skips = ['declared conditional'];
  expect(() => verifyReceipts('4', candidate, items)).toThrow(/no required unit cases executed/i);
});

it('retains other successful check receipts and first-cause diagnostics when multiple checks fail', () => {
  const good = receipts('4');
  const mixed = good.filter(r => r.id !== 'unit-2').map(r => ({ ...r, results: r.results.map(result =>
    result.command === 'renderer-types' ? { ...result, status: 'failure', error: 'tsc exited 2' } :
    result.command === 'integration:1/1' ? { ...result, status: 'cancelled' } : result) }));
  const summary = summarizeReceipts('4', candidate, mixed, ['Unreadable receipt flash-ci-unit-2: invalid JSON'], [{name:'CI / unit-2',status:'completed',conclusion:'cancelled'}]);
  expect(summary.complete).toBe(false);
  expect(summary.tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'static-build', status: 'incomplete', checks: expect.arrayContaining([
      {command:'renderer-types',status:'failure',error:'tsc exited 2'}, {command:'lint',status:'success'},
    ]) }),
    expect.objectContaining({id:'unit-1',status:'success'}), expect.objectContaining({id:'unit-2',status:'missing',jobConclusion:'cancelled'}),
    expect.objectContaining({id:'integration-1',status:'incomplete',checks:[{command:'integration:1/1',status:'cancelled'}]}),
  ]));
  expect(summary.counts.unit.passed).toBe(1);
  expect(summary.problems).toEqual(expect.arrayContaining([expect.stringContaining('invalid JSON'), expect.stringContaining('renderer-types'), expect.stringContaining('unit-2'), expect.stringContaining('integration:1/1')]));
  expect(summarizeReceipts('4', candidate, good).complete).toBe(true);
});
it('reads independent receipts even when one is corrupt, and preserves failed test identity', () => {
  const dir = mkdtempSync(join(tmpdir(),'panda-ci-receipts-'));
  try {
    mkdirSync(join(dir,'good')); mkdirSync(join(dir,'corrupt'));
    writeFileSync(join(dir,'good','receipt.json'),JSON.stringify(receipts('4')[0]));
    writeFileSync(join(dir,'corrupt','receipt.json'),'{bad');
    expect(loadReceipts(dir)).toMatchObject({receipts:[{id:'static-build'}],problems:[expect.stringContaining('corrupt')]});
    const file = join(dir,'report.json');
    writeFileSync(file, JSON.stringify({numPassedTests:1,numFailedTests:1,numPendingTests:0,testResults:[{name:process.cwd()+'/'+sampleFile,status:'failed',assertionResults:[{fullName:'required case',status:'failed',failureMessages:['original failure']}] }]}));
    expect(failedTestDiagnostic(file)).toMatchObject({report:'available', passed:1, failed:1, failures:[{file:sampleFile,name:'required case',message:'original failure'}]});
    expect(failedTestDiagnostic(join(dir,'missing.json'))).toEqual({report:'missing'});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it('rejects corrupt non-string manifest items without dropping other task evidence', () => {
  const bad = receipts('4');
  const row = bad.find(r => r.id === 'unit-1')!.results[0]!;
  for (const manifest of [row.manifest!.map(file => [file]), [{toString:null}, row.manifest![1]]]) {
    const modified = bad.map(r => ({...r,results:r.results.map(check => check.command === 'unit:1/2' ? {...check,manifest} : check)}));
    const summary = summarizeReceipts('4',candidate,modified);
    expect(summary.complete).toBe(false);
    expect(summary.tasks).toEqual(expect.arrayContaining([expect.objectContaining({id:'unit-1',status:'incomplete'}), expect.objectContaining({id:'integration-1',status:'success'})]));
  }
});
