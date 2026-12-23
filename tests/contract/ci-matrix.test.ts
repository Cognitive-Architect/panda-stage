import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { matrixPlan, verifyReceipts, testReport } = require('../../scripts/ci-matrix.cjs');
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
