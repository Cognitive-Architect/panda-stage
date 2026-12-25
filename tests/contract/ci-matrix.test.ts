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

  it('keeps optional timing comparisons separate from the native complete-coverage verdict', () => {
    const source = {candidate,runId:'42',attempt:1,runtime:{platform:'win32',arch:'x64',node:'v22.20.0',pnpm:'10.13.1',
      imageOS:'win25',imageVersion:'20261213',clean:true,nodeOptions:'none'}};
    const timed = receipts('4').map(receipt => ({ ...receipt, source, results:receipt.results.map(result => ({
      ...result, fileTimings:(result.files ?? []).map(file => ({file,environmentSetupMs:1,prepareMs:2,collectMs:3,setupMs:4,testsMs:5})),
    }))}));
    const summary = verifyReceipts('4',candidate,timed);
    expect(summary).toMatchObject({complete:true,counts:{unit:{passed:2},integration:{passed:1}},shardBalanceComparison:{
      unit:{kind:'offline-estimate-only',estimatedFileCount:0},integration:{kind:'offline-estimate-only',estimatedFileCount:0},
    }});
    timed.find(receipt=>receipt.id==='unit-2')!.results[0]!.fileTimings.push({file:'tests/unit/unexpected.test.ts',environmentSetupMs:-1,
      prepareMs:2,collectMs:3,setupMs:4,testsMs:5});
    expect(verifyReceipts('4',candidate,timed)).toMatchObject({complete:true,shardBalanceComparison:{unit:{kind:'unavailable'}}});
    timed.find(receipt=>receipt.id==='unit-2')!.results[0]!.status='failure';
    expect(summarizeReceipts('4',candidate,timed)).toMatchObject({complete:false,shardBalanceComparison:{unit:{kind:'unavailable'}}});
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

describe('Flash CI II attempt provenance and shadow prediction (FC2-U06–U08)', () => {
  const { resolveAttemptReceipts, predictReuse, collectHistory } = require('../../scripts/ci-matrix.cjs');
  const context = { repository:'owner/repo', repositoryId:'1', prNumber:2228, head:'branch-sha', base:'base-sha',
    candidate, tree:'candidate-tree', draft:true, workflowRef:'owner/repo/.github/workflows/ci.yml@refs/pull/2228/merge', runId:'200', attempt:1 };
  const runtime = { platform:'win32', arch:'x64', node:'v22.1.0', pnpm:'10.1.0', typescript:'5.9.1', eslint:'9.1.0',
    imageOS:'win22', imageVersion:'1', clean:true, nodeOptions:'' };
  const source = (runId: string, attempt: number) => ({...context, runId, attempt, runtime});
  const stamped = (run: string, attempt: number) => receipts('16').map(r => ({...r, source:source(run, attempt)}));
  const jobs = (run: string, attempt: number) => stamped(run, attempt).map((r,i) => ({
    id:i+1+attempt*100, name:'CI / '+r.id, attempt, status:'completed', conclusion:'success',
  }));

  it('keeps completed independent original jobs on an authorized same-run retry but never hides the newest failure', () => {
    const first = stamped('100',1), second = stamped('100',2);
    const firstStatuses = jobs('100',1);
    const secondStatus = {...jobs('100',2)[0]!, conclusion:'failure'};
    const failed = {...second[0]!, results:[{command:'renderer-types',status:'failure',error:'original error'}]};
    const selected = resolveAttemptReceipts('16', [...first, failed], [...firstStatuses, secondStatus], '100',2);
    expect(selected.problems).toEqual([]);
    expect(selected.receipts).toHaveLength(16);
    expect(selected.receipts.find((r: {id:string}) => r.id === 'renderer-types')).toMatchObject({
      source:{attempt:2}, results:[{status:'failure',error:'original error'}],
    });
    expect(summarizeReceipts('16',candidate,selected.receipts,selected.problems).complete).toBe(false);
    expect(summarizeReceipts('16',candidate,
      resolveAttemptReceipts('16',first,[...firstStatuses, secondStatus],'100',2).receipts).complete).toBe(false);
    expect(resolveAttemptReceipts('16',first,[], '100',2).receipts).toHaveLength(0);
    const oldFailure = {...first[0]!,results:[{command:'renderer-types',status:'failure',error:'first-attempt error'}]};
    const retry = resolveAttemptReceipts('16',[oldFailure,...first.slice(1),second[0]!],
      [{...firstStatuses[0]!,conclusion:'failure'},...firstStatuses.slice(1),jobs('100',2)[0]!],'100',2);
    expect(summarizeReceipts('16',candidate,retry.receipts,retry.problems).complete).toBe(true);
    expect(retry.priorAttempts).toEqual([expect.objectContaining({id:'renderer-types',attempt:1,jobConclusion:'failure',
      checks:[{command:'renderer-types',status:'failure',error:'first-attempt error'}]})]);
    const unreadable = resolveAttemptReceipts('16',[...first.slice(1),second[0]!],
      [...firstStatuses,jobs('100',2)[0]!],'100',2,[{name:'flash-ci-renderer-types-a1',problem:'old artifact corrupt'}]);
    expect(summarizeReceipts('16',candidate,unreadable.receipts,unreadable.problems).complete).toBe(true);
    expect(unreadable.priorAttempts).toContainEqual(expect.objectContaining({attempt:1,status:'unreadable'}));
    const noArtifact = resolveAttemptReceipts('16',[...first.slice(1),second[0]!],
      [{...firstStatuses[0]!,conclusion:'cancelled'},...firstStatuses.slice(1),jobs('100',2)[0]!],'100',2);
    expect(summarizeReceipts('16',candidate,noArtifact.receipts,noArtifact.problems).complete).toBe(true);
    expect(noArtifact.priorAttempts).toContainEqual(expect.objectContaining({id:'renderer-types',attempt:1,
      status:'missing-artifact',jobConclusion:'cancelled',jobId:firstStatuses[0]!.id}));
    expect(resolveAttemptReceipts('16',[...first.slice(1),second[0]!],
      [...firstStatuses,jobs('100',2)[0]!],'100',2,[{name:'flash-ci-renderer-types-a2',problem:'latest artifact corrupt'}]).problems).toContain('latest artifact corrupt');
  });

  it('does not let missing, stale, duplicate or mismatched attempt receipts supply coverage', () => {
    const first = stamped('100',1);
    const second = stamped('100',2);
    const selected = resolveAttemptReceipts('16',[...first,second[0]!,second[0]!],[...jobs('100',1),jobs('100',2)[0]!],'100',2);
    expect(selected.problems).toEqual(expect.arrayContaining([expect.stringContaining('renderer-types')]));
    for(const r of [{...first[0]!, source:source('foreign',1)}, {...first[0]!, artifactName:'flash-ci-renderer-types-a2'}]) {
      const mismatch = resolveAttemptReceipts('16',[r,...first.slice(1)],jobs('100',1),'100',1);
      expect(mismatch.problems).not.toHaveLength(0);
      expect(mismatch.receipts.find((entry: {id:string}) => entry.id === 'renderer-types')).toBeUndefined();
    }
  });

  it('rejects stale job lists contradicted by a later readable or unreadable attempt artifact', () => {
    const first = stamped('100',1), second = stamped('100',2);
    const staleJobs = jobs('100',1);
    const failure = {...second[0]!,results:[{command:'renderer-types',status:'failure'}]};
    for (const newer of [second[0]!,failure]) {
      const selected = resolveAttemptReceipts('16',[...first,newer],staleJobs,'100',2);
      expect(selected.receipts.find((r:{id:string}) => r.id === 'renderer-types')).toBeUndefined();
      expect(selected.problems).toEqual(expect.arrayContaining([expect.stringMatching(/newer.*renderer-types/i)]));
      expect(summarizeReceipts('16',candidate,selected.receipts,selected.problems).complete).toBe(false);
    }
    const unreadable = resolveAttemptReceipts('16',first,staleJobs,'100',2,[{name:'flash-ci-renderer-types-a2',problem:'new receipt unreadable'}]);
    expect(unreadable.receipts.find((r:{id:string}) => r.id === 'renderer-types')).toBeUndefined();
    const uncompleted = resolveAttemptReceipts('16',first,[{...staleJobs[0]!,status:'in_progress'},...staleJobs.slice(1)],'100',2);
    expect(uncompleted.receipts.find((r:{id:string}) => r.id === 'renderer-types')).toBeUndefined();
  });


  it('recognizes GitHub retained successful job copies without treating them as new executions', () => {
    const first = stamped('100',1), second = stamped('100',2);
    const timestamp = (offset: number) => new Date(Date.UTC(2026,11,25,4,13,0)+offset*1000).toISOString();
    const execution = (offset: number) => ({
      run_id:100, head_sha:'a'.repeat(40), started_at:timestamp(offset), completed_at:timestamp(offset+10),
      steps:[
        {name:'Execute assigned checks',number:11,status:'completed',conclusion:'success',started_at:timestamp(offset+1),completed_at:timestamp(offset+6)},
        {name:'Publish compact coverage receipt',number:12,status:'completed',conclusion:'success',started_at:timestamp(offset+7),completed_at:timestamp(offset+7)},
      ],
    });
    const original = jobs('100',1).map((job,i) => ({...job,...execution(i*15)}));
    // Github may assign a new job ID to the retained record in the latest
    // attempt although the underlying execution and upload did not recur.
    const retained = original.slice(1).map(job => ({...job,id:job.id+100,attempt:2}));
    const reran = {...jobs('100',2)[0]!,...execution(500)};
    const statuses = [...original,reran,...retained];
    const artifacts = [second[0]!,...first.slice(1)];
    const selected = resolveAttemptReceipts('16',artifacts,statuses,'100',2);
    expect(selected.problems).toEqual([]);
    expect(summarizeReceipts('16',candidate,selected.receipts,selected.problems,selected.statuses).complete).toBe(true);
    expect(selected.receipts.filter((r:{source:{attempt:number}}) => r.source.attempt === 1)).toHaveLength(15);
    expect(selected.statuses.find((j:{name:string}) => j.name === original[1]!.name).id).toBe(original[1]!.id);

    const target = retained[0]!;
    const withTarget = (replacement: object) => [...original,reran,{...target,...replacement},...retained.slice(1)];
    for (const replacement of [
      execution(600), {conclusion:'failure'}, {conclusion:'cancelled'}, {status:'in_progress'},
      {steps:[]}, {started_at:null}, {completed_at:null}, {run_id:101}, {head_sha:'b'.repeat(40)},
      {steps:target.steps.map((step,i) => i === 0 ? {...step,completed_at:timestamp(999)} : step)},
    ]) {
      const rejected = resolveAttemptReceipts('16',artifacts,withTarget(replacement),'100',2);
      expect(rejected.receipts.find((r:{id:string}) => r.id === first[1]!.id)).toBeUndefined();
      expect(rejected.problems.length).toBeGreaterThan(0);
    }
    // Identically malformed metadata is not an independently proven copy.
    for (const bad of [
      {...target,completed_at:timestamp(0)},
      {...target,steps:target.steps.map((step,i) => i === 1 ? {...step,number:1} : step)},
      {...target,steps:target.steps.map((step,i) => i === 1 ? {...step,started_at:timestamp(15),completed_at:timestamp(16)} : step)},
    ]) {
      const old = original.map(job => job.name === target.name ? {...bad,id:job.id,attempt:1} : job);
      const selected = resolveAttemptReceipts('16',artifacts,[...old,reran,bad,...retained.slice(1)],'100',2);
      expect(selected.receipts.find((r:{id:string}) => r.id === first[1]!.id)).toBeUndefined();
      expect(selected.problems.length).toBeGreaterThan(0);
    }
    const duplicate = resolveAttemptReceipts('16',artifacts,[...statuses,{...target,id:9999}],'100',2);
    expect(duplicate.problems).toContain('Ambiguous job attempt: '+first[1]!.id);
    const newer = resolveAttemptReceipts('16',[...artifacts,second[1]!],statuses,'100',2);
    expect(newer.problems.some((p:string) => p.includes('Newer artifact contradicts'))).toBe(true);
    const unreadable = resolveAttemptReceipts('16',artifacts,statuses,'100',2,[{name:'flash-ci-'+first[1]!.id+'-a2',problem:'unreadable new artifact'}]);
    expect(unreadable.problems.some((p:string) => p.includes('Newer artifact contradicts'))).toBe(true);
  });

  it('does not compare a native retained receipt with itself as a new observation', () => {
    const first = stamped('200',1), latest = stamped('200',2);
    const history = first.map((receipt,i) => ({receipt,job:{...jobs('200',1)[i]!,id:2000+i},
      artifact:{id:3000+i,name:'flash-ci-'+receipt.id+'-a1'},run:{id:'200',workflowId:'10',runNumber:1},sourceVerified:true}));
    const predicted = predictReuse('16',{...context,attempt:2},[latest[0]!,...first.slice(1)],history);
    expect(predicted.tasks.find((t:{command:string}) => t.command === 'renderer-types').state).toBe('shadow-match');
    expect(predicted.tasks.find((t:{command:string}) => t.command === 'electron-types').state).toBe('native-retained');
    expect(predicted.tasks.find((t:{command:string}) => t.command === 'unit:1/8').state).toBe('native-retained');
    expect(predicted.tasks.filter((t:{state:string}) => t.state === 'shadow-match')).toHaveLength(1);
    expect(predicted.authorizedReuse).toEqual([]);
    expect(predictReuse('16',context,first,history).tasks.find((t:{command:string})=>t.command==='renderer-types').state).toBe('execute');
  });

  it('binds old attempt evidence using an independent run/job/artifact listing, never the artifact self-report', () => {
    const baseRun = {workflow_id:10, event:'pull_request',repository:{id:1},head_repository:{id:1},
      path:'.github/workflows/ci.yml',pull_requests:[{number:2228}],head_sha:'branch-sha'};
    const current = {...baseRun,id:200,run_number:2,run_attempt:1};
    const prior = {...baseRun,id:100,run_number:1,run_attempt:2};
    const manifest = stamped('100',1);
    const successful = jobs('100',1).map(j => ({...j,run_id:100}));
    const newerFailure = {...successful[0]!,id:999,conclusion:'failure'};
    const artifacts = manifest.slice(0,3).map((receipt,i) => ({id:300+i,name:'flash-ci-'+receipt.id+'-a1',
      expired:false,digest:'sha256:'+'a'.repeat(64),workflow_run:{id:100,repository_id:1,head_repository_id:1,head_sha:'branch-sha'}}));
    artifacts[2]!.workflow_run.id = 700; // receipt's matching JSON does not establish artifact origin
    const downloads: number[] = [];
    const client = {
      get:(endpoint:string) => endpoint.startsWith('runs/') ? current : {workflow_runs:[current,prior]},
      list:(endpoint:string) => endpoint.includes('artifacts') ? artifacts :
        endpoint.includes('/2/jobs') ? [newerFailure] : successful,
      download:(artifact:{id:number}) => { downloads.push(artifact.id); return manifest[artifact.id-300]; },
    };
    const found = collectHistory('16',context,'200',1,client);
    expect(found.history).toEqual(expect.arrayContaining([
      expect.objectContaining({taskId:'renderer-types',job:expect.objectContaining({conclusion:'failure'}),sourceVerified:false}),
      expect.objectContaining({taskId:'electron-types',sourceVerified:true,artifact:expect.objectContaining({id:301})}),
      expect.objectContaining({taskId:'lint',sourceVerified:false,reason:expect.stringContaining('unbound')}),
    ]));
    expect(downloads).toEqual([301]);
    // A later attempt may already have uploaded a failed receipt before a
    // stale jobs API returns it. Never fall back to attempt 1's green.
    const newerArtifact = {...artifacts[0]!,id:999,name:'flash-ci-renderer-types-a2'};
    const staleClient = {...client,list:(endpoint:string) => endpoint.includes('artifacts') ? [...artifacts,newerArtifact] :
      endpoint.includes('/2/jobs') ? [] : successful};
    const stale = collectHistory('16',context,'200',1,staleClient);
    expect(stale.history.find((t:{taskId:string})=>t.taskId==='renderer-types')).toMatchObject({
      sourceVerified:false,reason:expect.stringMatching(/newer.*artifact/i)});
    expect(downloads).not.toContain(300);
    const ownDownloads: number[] = [];
    const retryClient = {
      get:()=>({...current,run_attempt:2}),
      list:(endpoint:string)=>endpoint.includes('artifacts') ? [artifacts[0]!,newerArtifact].map(a=>({...a,workflow_run:{...a.workflow_run,id:200}})) :
        successful.map(j=>({...j,run_id:200})),
      download:(artifact:{id:number})=>{ownDownloads.push(artifact.id);return stamped('200',1)[0];},
    };
    // Current attempt's artifact is not part of the historical source window.
    expect(collectHistory('16',{...context,attempt:2},'200',2,retryClient).history.find((t:{taskId:string})=>t.taskId==='renderer-types')).toMatchObject({sourceVerified:true});
    expect(ownDownloads).toEqual([300]);
    // An artifact from a different source head must never borrow the active
    // candidate's receipt just because its task and run identity match.
    prior.head_sha = 'older-head';
    const differentHead = collectHistory('16',context,'200',1,client);
    expect(differentHead.history.every((entry:{sourceVerified:boolean})=>!entry.sourceVerified)).toBe(true);
    expect(downloads).toEqual([301,301]);
    // Non-same-repository data must not be used even if the artifact claims this PR.
    current.head_repository = {id:2};
    expect(collectHistory('16',context,'200',1,client).history).toEqual([]);
  });

  it('compares independently verified non-document inputs across successive candidate commits in shadow only', () => {
    const sha = (digit:string) => digit.repeat(40);
    const oldHead = sha('a'), oldCandidate = sha('b'), oldTree = sha('c');
    const head = sha('d'), newCandidate = sha('e'), newTree = sha('f'), base = sha('1');
    const priorContext = {...context,head:oldHead,base,candidate:oldCandidate,tree:oldTree};
    const currentContext = {...context,head,base,candidate:newCandidate,tree:newTree};
    const baseRun = {workflow_id:10,event:'pull_request',repository:{id:1},head_repository:{id:1},
      path:'.github/workflows/ci.yml',pull_requests:[{number:2228}],run_attempt:1};
    const currentRun = {...baseRun,id:200,run_number:2,head_sha:head};
    const priorRun = {...baseRun,id:100,run_number:1,head_sha:oldHead};
    const old = stamped('100',1).map(r=>({...r,candidate:oldCandidate,source:{...r.source,...priorContext,runId:'100'}}));
    const now = stamped('200',1).map(r=>({...r,candidate:newCandidate,source:{...r.source,...currentContext}}));
    const artifacts = old.slice(0,3).map((r,i)=>({id:300+i,name:'flash-ci-'+r.id+'-a1',
      expired:false,digest:'sha256:'+'a'.repeat(64),workflow_run:{id:100,repository_id:1,head_repository_id:1,head_sha:oldHead}}));
    const work = jobs('100',1).map(j=>({...j,run_id:100}));
    const shared = [
      {path:'scripts/ci-matrix.cjs',mode:'100644',type:'blob',sha:sha('2')},
      {path:'src/domain/a.ts',mode:'100644',type:'blob',sha:sha('3')},
      {path:'tsconfig.json',mode:'100644',type:'blob',sha:sha('4')},
      {path:'pnpm-lock.yaml',mode:'100644',type:'blob',sha:sha('5')},
    ];
    const doc = {path:'docs/readme.md',mode:'100644',type:'blob',sha:sha('6')};
    const currentTree = {sha:newTree,truncated:false,tree:[...shared,{...doc,sha:sha('7')}]};
    const historicalTree = {sha:oldTree,truncated:false,tree:[...shared,doc]};
    const client = {
      get:(endpoint:string)=>endpoint.startsWith('runs/')?currentRun:{workflow_runs:[currentRun,priorRun]},
      list:(endpoint:string)=>endpoint.includes('artifacts')?artifacts:work,
      download:(artifact:{id:number})=>old[artifact.id-300],
      isAncestor:(ancestor:string,descendant:string)=>ancestor===oldHead && descendant===head,
      commit:(id:string)=>({sha:id,tree:{sha:oldTree},parents:[{sha:base},{sha:oldHead}]}),
      tree:(id:string)=>id===oldTree?historicalTree:currentTree,
    };
    const compare = (candidateClient=client) => predictReuse('16',currentContext,now,
      collectHistory('16',currentContext,'200',1,candidateClient).history);
    const result = compare();
    expect(result.execute).toEqual(matrixPlan('16'));
    expect(result.authorizedReuse).toEqual([]);
    expect(result.tasks.filter((t:{state:string})=>t.state==='shadow-match').map((t:{command:string})=>t.command))
      .toEqual(['renderer-types','electron-types','lint']);
    expect(result.tasks.find((t:{command:string})=>t.command==='renderer-types').reason).toMatch(/cross-candidate/i);
    expect(result.tasks.find((t:{command:string})=>t.command==='unit:1/8').state).toBe('execute');
    const matchesAfterChange = (path:string) => {
      const tree = (id:string) => {
        const snapshot = id === oldTree ? historicalTree : currentTree;
        return {...snapshot,tree:snapshot.tree.map(row=>row.path===doc.path?{...row,path}:row)};
      };
      const prediction = compare({...client,tree});
      expect(prediction.authorizedReuse).toEqual([]);
      expect(prediction.execute).toEqual(matrixPlan('16'));
      return prediction.tasks.filter((t:{state:string})=>t.state==='shadow-match').map((t:{command:string})=>t.command);
    };
    for (const path of ['docs/sample.png','CONTRIBUTING.md','docs/sample.svg','CHANGELOG.md']) {
      expect(matchesAfterChange(path)).toEqual(['renderer-types','electron-types','lint']);
    }
    expect(matchesAfterChange('eslint.config.mjs')).toEqual(['renderer-types','electron-types']);
    expect(matchesAfterChange('tsconfig.electron.json')).toEqual(['renderer-types']);
    expect(matchesAfterChange('src/domain/unknown.json')).toEqual([]);
    const ruleChanged = {...historicalTree,tree:historicalTree.tree.map(row=>row.path==='scripts/ci-matrix.cjs'?{...row,sha:sha('8')}:row)};
    const rule = compare({...client,tree:(id:string)=>id===oldTree?ruleChanged:currentTree});
    expect(rule.tasks.find((t:{command:string})=>t.command==='renderer-types')).toMatchObject({state:'execute',reason:expect.stringMatching(/inputs|rules/i)});
    expect(compare({...client,tree:(id:string)=>id===oldTree?{...historicalTree,truncated:true}:currentTree})
      .tasks.some((t:{state:string})=>t.state==='shadow-match')).toBe(false);
    expect(compare({...client,isAncestor:()=>false}).tasks.some((t:{state:string})=>t.state==='shadow-match')).toBe(false);
    expect(compare({...client,commit:(id:string)=>({sha:id,tree:{sha:oldTree},parents:[{sha:base},{sha:head}]})})
      .tasks.some((t:{state:string})=>t.state==='shadow-match')).toBe(false);
  });

  it('compares only source-bound same-candidate static successes in shadow, keeping every full-run task', () => {
    const current = stamped('200',1), old = stamped('100',1);
    const historical = old.map((receipt,i) => ({
      receipt, job:{...jobs('100',1)[i]!, id:2000+i}, artifact:{id:3000+i, name:'flash-ci-'+receipt.id+'-a1'},
      run:{id:'100',workflowId:'10',runNumber:1}, sourceVerified:true,
    }));
    const predicted = predictReuse('16',context,current,historical);
    expect(predicted.execute).toEqual(matrixPlan('16'));
    expect(predicted.authorizedReuse).toEqual([]);
    expect(predicted.tasks.filter((t: {state:string}) => t.state === 'shadow-match').map((t:{command:string}) => t.command)).toEqual(['renderer-types','electron-types','lint']);
    expect(predicted.tasks.find((t:{command:string}) => t.command === 'unit:1/8').reason).toMatch(/real execution/i);
    expect(predicted.tasks.find((t:{command:string}) => t.command === 'build').state).toBe('execute');
    const untrusted = predictReuse('16',context,current,historical.map(h => ({...h,sourceVerified:false})));
    expect(untrusted.tasks.every((t:{state:string}) => t.state === 'execute')).toBe(true);
    const changed = predictReuse('16',{...context,base:'new-base'},current,historical);
    expect(changed.tasks.every((t:{state:string}) => t.state === 'execute')).toBe(true);
    const layoutChanged = predictReuse('8',context,current,historical);
    expect(layoutChanged.tasks.every((t:{state:string}) => t.state === 'execute')).toBe(true);
    const currentFailure = {...current[0]!, results:[{command:'renderer-types',status:'failure'}]};
    const partial = predictReuse('16',context,[currentFailure,...current.slice(1)],historical);
    expect(partial.tasks.find((t:{command:string}) => t.command === 'renderer-types').reason).toMatch(/current.*failure/i);
    const newerFailure = {...historical[0]!,run:{id:'101',workflowId:'10',runNumber:2},job:{...historical[0]!.job,conclusion:'failure'},receipt:{...old[0],source:source('101',1)}};
    expect(predictReuse('16',context,current,[...historical,newerFailure]).tasks.find((t:{command:string}) => t.command === 'renderer-types').reason).toMatch(/prior.*failure/i);
  });
});
