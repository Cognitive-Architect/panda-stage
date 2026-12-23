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
        manifest: i === '1' ? files : undefined, passed: 1, skipped: 0, skips: [],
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
    expect(() => verifyReceipts('4', candidate, bad)).toThrow(/duplicated unit file/);
    const empty = receipts('4');
    empty.find(r => r.id === 'unit-1')!.results[0]!.files = [];
    expect(() => verifyReceipts('4', candidate, empty)).toThrow(/no verified test files/i);
  });
});

it('rejects unfinished Vitest assertions even if the JSON reporter claims success', () => {
  const report = (status: string) => ({
    success: true, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: 1,
    numPassedTests: 0, numPendingTests: 1, numTodoTests: 0,
    testResults: [{ name: process.cwd() + '/tests/unit/example.test.ts', status: 'passed', assertionResults: [{ status, fullName: 'fixture' }] }],
  });
  expect(testReport(report('skipped'))).toMatchObject({ skipped: 1 });
  expect(() => testReport(report('pending'))).toThrow(/incomplete or failed/i);
});
