import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { summarizePhases, compareShardBalance } = require('../../scripts/ci-timing.cjs');
const t = (s: number) => new Date(Date.UTC(2026, 11, 24, 0, 0, s)).toISOString();
const step = (name: string, start: number, end: number) => ({ name, started_at: t(start), completed_at: t(end), conclusion: 'success' });

it('reports actual full-run phases without pretending the bundled cache restore is independently timed', () => {
  const row = {
    name: 'CI / unit-1', id: 1, status: 'completed', conclusion: 'success', started_at: t(10), completed_at: t(90),
    steps: [step('Run actions/checkout@v4', 12, 22), step('Run pnpm/action-setup@v4', 22, 25),
      step('Run actions/setup-node@v4', 25, 35), step('Install dependencies', 35, 40),
      step('Execute assigned checks', 40, 80), step('Publish compact coverage receipt', 80, 84)],
  };
  const result = summarizePhases([row], true);
  expect(result.jobs[0]).toMatchObject({
    name: row.name, seconds: 80, completedAt:t(90), secondsBeforeLastBusinessCompletion:0, checkoutSeconds: 10, packageManagerSetupSeconds: 3,
    nodeSetupIncludingCacheSeconds: 10, cacheRestoreSeconds: null, frozenInstallSeconds: 5,
    executionSeconds: 40, uploadSeconds: 4, unclassifiedSeconds: 8,
  });
  expect(result.lastBusinessCompletion).toEqual({ name: row.name, completedAt: t(90) });
  expect(summarizePhases([row]).lastBusinessCompletion).toBeNull();
  const coordinator = (name: string, start: number, end: number, steps: ReturnType<typeof step>[]) =>
    ({name, started_at:t(start), completed_at:t(end), status:'completed', conclusion:'success', steps});
  const route = coordinator('CI scope and plan',1,8,[]);
  const core = coordinator('Core CI',95,101,[step('Run actions/download-artifact@v4',95,97),step('Verify complete matrix coverage',97,99)]);
  const final = coordinator('Final CI result',103,105,[step('Report result',104,105)]);
  expect(summarizePhases([route,row,core,final],true).aggregation).toMatchObject({
    receiptDownloadSeconds:2,coverageVerificationSeconds:2,coreStatusSeconds:null,finalReportSeconds:1,
    afterRouteBeforeBusinessSeconds:2,afterBusinessBeforeCoreSeconds:5,afterCoreBeforeFinalSeconds:2,
  });
  const incomplete = summarizePhases([{ ...row, status: 'in_progress', completed_at: null, steps: [] }]);
  expect(incomplete.jobs[0]).toMatchObject({ seconds: null, executionSeconds: null, unclassifiedSeconds: null });
  expect(incomplete.lastBusinessCompletion).toBeNull();
  const inconsistent = summarizePhases([{ ...row, steps: [...row.steps, step('Install dependencies', 35, 40)] }]);
  expect(inconsistent.jobs[0]).toMatchObject({ frozenInstallSeconds: null, unclassifiedSeconds: null });
});

const f = (name: string) => 'tests/unit/' + name + '.test.ts';
const source = { candidate: 'candidate', runId: 42, attempt: 1, platform: 'win32', arch: 'x64', suite: 'unit', costKind: 'module-diagnostic' };
it('compares current native assignment with a deterministic offline longest-first file assignment; no omission, duplicate or proof of speed', () => {
  const files = ['a', 'b', 'c', 'd', 'new'].map(f);
  const timing = (file: string, ms: number) => ({ file, environmentSetupMs: 1, prepareMs: 1, collectMs: ms - 3, setupMs: 1, testsMs: 0 });
  const history = { ...source, files: [timing(f('a'), 90), timing(f('b'), 70), timing(f('c'), 20), timing(f('d'), 10)] };
  const native = [files.slice(0, 2), files.slice(2)] as const;
  const result = compareShardBalance(files, native, history, { platform: 'win32', arch: 'x64', suite: 'unit' });
  expect(result).toMatchObject({ kind: 'offline-estimate-only', estimatedFiles: [f('new')], nativePeakWeightMs: 160, balancedPeakWeightMs: 120 });
  expect(result.balanced.flatMap((group: {files: string[]}) => group.files).sort()).toEqual([...files].sort());
  expect(compareShardBalance(files, native, { ...history, platform: 'linux' }, { platform: 'win32', arch: 'x64', suite: 'unit' }))
    .toMatchObject({ kind: 'unavailable' });
  expect(compareShardBalance(files, [native[0], [f('a'), ...native[1]]], history, { platform: 'win32', arch: 'x64', suite: 'unit' }))
    .toMatchObject({ kind: 'unavailable' });
  expect(compareShardBalance(files, native, { ...history, files: [history.files[0], history.files[0]] }, { platform: 'win32', arch: 'x64', suite: 'unit' }))
    .toMatchObject({ kind: 'unavailable' });
  expect(compareShardBalance(files, native, { ...history, files: [] }, { platform: 'win32', arch: 'x64', suite: 'unit' }))
    .toMatchObject({ kind: 'unavailable' });
});

it('only emits compact shard evidence after complete same-attempt native receipts, without altering coverage', () => {
  const { summarizeShardBalance } = require('../../scripts/ci-timing.cjs');
  const files = ['a', 'b', 'c', 'd'].map(f);
  const common = {candidate:'candidate',runId:'42',attempt:1,runtime:{ platform:'win32',arch:'x64',node:'v22.20.0',pnpm:'10.13.1',imageOS:'win25',imageVersion:'20261213',clean:true,nodeOptions:'none' }};
  const receipts = [0, 1].map(index=>({
    candidate:'candidate',platform:'win32',source:common,
    results:[{status:'success',command:`unit:${index+1}/2`,manifest:index===0?files:undefined,
      files:files.slice(index*2,index*2+2),fileTimings:files.slice(index*2,index*2+2).map((file,i)=>({
        file,environmentSetupMs:1,prepareMs:1,collectMs:index===0?100-i:2+i,setupMs:1,testsMs:1,
      }))}],
  }));
  const result = summarizeShardBalance(true, 'candidate', receipts);
  expect(result.unit).toMatchObject({ kind:'offline-estimate-only', estimatedFileCount:0, native:[{fileCount:2},{fileCount:2}], balanced:[{fileCount:2},{fileCount:2}] });
  expect(result.integration).toMatchObject({kind:'unavailable'});
  expect(summarizeShardBalance(false,'candidate',receipts).unit).toMatchObject({kind:'unavailable'});
  expect(summarizeShardBalance(true,'candidate',[receipts[0],{...receipts[1],source:{...common,attempt:2}}]).unit).toMatchObject({kind:'unavailable'});
});
