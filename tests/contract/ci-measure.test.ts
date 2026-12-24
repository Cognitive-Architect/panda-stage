import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
const require = createRequire(import.meta.url);
const { summarizeRun } = require('../../scripts/ci-measure.cjs');
const t = (seconds: number) => new Date(Date.UTC(2026,11,23,0,0,seconds)).toISOString();
const run = { id:1, head_sha:'candidate', event:'pull_request', run_attempt:1, created_at:t(0), run_started_at:t(10), status:'completed', conclusion:'success' };
let jobId = 0;
const step = (name:string, conclusion='success', at=20) => ({name,conclusion,completed_at:t(at)});
const job = (name:string,start:number,end:number,conclusion='success',steps:ReturnType<typeof step>[] = []) => ({
  id:++jobId, run_id:run.id, head_sha:run.head_sha, run_attempt:run.run_attempt, name, started_at:t(start), completed_at:t(end), status:'completed', conclusion, steps,
});
const all = <T>(jobs:T[]) => ({total_count:jobs.length,jobs});
const normalJobs = () => [
  job('CI scope and plan',10,20,'success',[step('Validate diff whitespace'),step('Plan complete verification')]),
  job('Flash CI feedback (L2 only)',10,30,'success',[step('Early feedback (selected range)','success',25)]),
  ...['static-build','unit-1','unit-2','integration-1'].map((id,i)=>job('CI / '+id,20,40+i*2,'success',[step('Execute assigned checks'),step('Publish compact coverage receipt')])),
  job('Core CI',48,50,'success',[step('Verify complete matrix coverage')]),job('Final CI result',50,60),
];
it('accounts separately for queue, selected feedback, full result and overlapping runner occupation', () => {
  const jobs = normalJobs();
  const result = summarizeRun(run,all(jobs),[{start:t(10),end:t(25)},{start:t(20),end:t(30)}]);
  expect(result).toMatchObject({queueSeconds:10,selectedFeedback:{result:'success',seconds:25},finalCompleteSeconds:60,
    totalCompletedJobSpanSeconds:60,peakCompletedJobConcurrency:5,completedRunnerMinutes:(10+20+20+22+24+26+2+10)/60,
    agentBlockedSeconds:20,eligibleForSuccessComparison:true,scope:{layout:'4',known:true},
    phaseBreakdown:{lastBusinessCompletion:{name:'CI / integration-1',completedAt:t(46)},
      aggregation:{afterRouteBeforeBusinessSeconds:0,afterBusinessBeforeCoreSeconds:2,afterCoreBeforeFinalSeconds:0}}});
});
it('retains partial diagnosis for arrays, truncated pagination, or final-only snapshots', () => {
  const final = job('Final CI result',50,60);
  for (const payload of [[final],{total_count:2,jobs:[final]},all([final]), normalJobs()]) {
    const result = summarizeRun(run,payload);
    expect(result).toMatchObject({completeData:false,eligibleForSuccessComparison:false,finalCompleteSeconds:null,totalCompletedJobSpanSeconds:null,
      completedRunnerMinutes:null,peakCompletedJobConcurrency:null,observedFinalSuccessFromInitialTriggerSeconds:60});
    expect(result.observedRunnerMinutes).toBeGreaterThan(0);
  }
  expect(()=>summarizeRun(run,all([{...final,run_id:2}]))).toThrow(/mismatched/i);
  expect(()=>summarizeRun(run,all([{...final,head_sha:'other'}]))).toThrow(/mismatched/i);
  expect(()=>summarizeRun(run,all([{...final,run_attempt:2}]))).toThrow(/mismatched/i);
});
it('does not include red, cancelled, incomplete or partial retry in success comparison', () => {
  const jobs=normalJobs();
  const failed=jobs.map(j=>j.name==='CI / unit-1'?{...j,conclusion:'failure',steps:[step('Execute assigned checks','failure',29)]}:j);
  const result=summarizeRun({...run,conclusion:'failure'},all(failed));
  expect(result).toMatchObject({conclusion:'failure',eligibleForSuccessComparison:false,finalCompleteSeconds:null,observedFinalSuccessFromInitialTriggerSeconds:60,
    firstFailedCheckCompletion:{job:'CI / unit-1',step:'Execute assigned checks',seconds:29}});
  expect(result.completedRunnerMinutes).toBeGreaterThan(0);
  for (const status of ['in_progress','completed']) {
    const partial=failed.slice(0,3).map(j=>j.name==='CI / static-build'?{...j,status:'in_progress',completed_at:null}:j);
    expect(summarizeRun({...run,status,conclusion:status==='completed'?'cancelled':null},all(partial)))
      .toMatchObject({eligibleForSuccessComparison:false,finalCompleteSeconds:null,completedRunnerMinutes:null,unfinishedJobs:['CI / static-build']});
  }
  const retry=summarizeRun({...run,run_attempt:2},all(jobs.slice(-1).map(j=>({...j,run_attempt:2}))));
  expect(retry).toMatchObject({queueSeconds:null,finalCompleteSeconds:null,cumulativeRetryFinalSeconds:null,observedFinalSuccessFromInitialTriggerSeconds:60,completedRunnerMinutes:null});
  const fullRetry=summarizeRun({...run,run_attempt:2},all(jobs.map(j=>({...j,run_attempt:2}))));
  expect(fullRetry).toMatchObject({queueSeconds:null,finalCompleteSeconds:null,cumulativeRetryFinalSeconds:60,completedRunnerMinutes:null});
});
it('recognizes docs-only only from a valid route marker and serial from its original checks', () => {
  const final=job('Final CI result',50,60),core=job('Core CI',45,50);
  const route=job('CI scope and plan',10,20,'success',[step('Validate diff whitespace'),step('Validate documentation links'),step('Confirm docs-only scope')]);
  expect(summarizeRun(run,all([final,core,route]))).toMatchObject({scope:{layout:'docs'},eligibleForSuccessComparison:true});
  const serial=job('CI / serial',20,45,'success',['Typecheck','Lint','Unit tests','Integration tests','Build'].map(name=>step(name+' (serial compatibility)')));
  const serialRoute=job('CI scope and plan',10,20,'success',[step('Validate diff whitespace'),step('Plan complete verification')]);
  expect(summarizeRun(run,all([final,core,serialRoute,serial]))).toMatchObject({scope:{layout:'1'},eligibleForSuccessComparison:true});
  expect(summarizeRun(run,all([final,core,serialRoute]))).toMatchObject({scope:{known:false},eligibleForSuccessComparison:false});
});
it('counts a scope-expansion validation failure without claiming selected feedback', () => {
  const expanded=job('Flash CI feedback (L2 only)',10,25,'failure',[step('Scope expanded to complete checks','failure',24)]);
  const result=summarizeRun({...run,conclusion:'failure'},all([expanded,job('Final CI result',50,60,'failure')]));
  expect(result).toMatchObject({selectedFeedback:null,firstFailedCheckCompletion:{seconds:24},finalCompleteSeconds:null});
});

it('preserves complete paginated jobs and distinguishes an observed first error from check completion and agent receipt', () => {
  const jobs = normalJobs();
  const pages = [ { total_count: jobs.length, jobs: jobs.slice(0, 4) }, { total_count: jobs.length, jobs: jobs.slice(3) } ];
  const observed = [
    { run: run.id, attempt: 1, jobId: jobs[1]!.id, kind: 'first-error-log', at: t(21), fragment: 'original line' },
    { run: run.id, attempt: 1, jobId: jobs[1]!.id, kind: 'agent-received-feedback', at: t(27) },
  ];
  expect(summarizeRun(run, pages, undefined, observed)).toMatchObject({ paginationComplete: true,
    firstErrorLog: { seconds: 21, fragment: 'original line' }, agentReceivedFeedback: { seconds: 27 },
    selectedFeedback: { seconds: 25 }, queueSeconds: 10 });
  expect(summarizeRun(run, pages.slice(0, 1))).toMatchObject({ paginationComplete: false,
    firstErrorLog: null, agentReceivedFeedback: null });
  expect(() => summarizeRun(run, pages, undefined, [{ ...observed[0], attempt: 2 }])).toThrow(/identity/);
  expect(() => summarizeRun(run, [pages[0], { ...pages[1], jobs: [{ ...jobs[3], conclusion: 'failure' }] }])).toThrow(/duplicate/);
});

it('marks observations outside their own job window or with missing timestamps unknown, but allows delivery after completion', () => {
  const failed = job('CI / unit-1',30,40,'failure',[step('Execute assigned checks','failure',39)]);
  const observations = (kind:string, at:unknown) => [{ run:run.id, attempt:1, jobId:failed.id, kind, at }];
  for (const at of [t(1),t(29),t(41),null,'not-a-date']) {
    expect(summarizeRun(run,all([failed]),undefined,observations('first-error-log',at)).firstErrorLog).toBeNull();
  }
  for (const timestamps of [{conclusion:'skipped'},{started_at:null},{completed_at:null},{completed_at:t(29)}]) {
    expect(summarizeRun(run,all([{ ...failed,...timestamps }]),undefined,observations('first-error-log',t(32))).firstErrorLog).toBeNull();
  }
  for (const at of [t(30),t(32),t(40)]) {
    expect(summarizeRun(run,all([failed]),undefined,observations('first-error-log',at)).firstErrorLog).toMatchObject({at});
  }
  expect(summarizeRun(run,all([failed]),undefined,observations('agent-received-feedback',t(29))).agentReceivedFeedback).toBeNull();
  expect(summarizeRun(run,all([failed]),undefined,observations('agent-received-feedback',t(45))).agentReceivedFeedback).toMatchObject({seconds:45});
});

it('links observed error evidence and in-flight job windows without inventing missing diagnostics', () => {
  const failed = { ...job('CI / unit-1',30,40,'failure'), html_url:'https://github.com/owner/repo/actions/runs/1/job/12' };
  const concurrent = job('CI / unit-2',20,50);
  const finished = job('CI / static-build',10,32);
  const later = job('Core CI',45,50);
  const unknown = { ...job('CI / integration-1',20,45), completed_at:null, status:'in_progress' };
  const beforeRun = job('CI / unit-3',-10,50);
  const jobs = [failed, concurrent, finished, later, unknown, beforeRun];
  const observed = { run:run.id, attempt:1, jobId:failed.id, kind:'first-error-log', at:t(32),
    location:'src/domain/cart.ts:11', fragment:'TS2322: cannot assign value', possibleCause:'Wrong value type',
    rerunCommand:['pnpm','ci:types'] };
  const result = summarizeRun(run,all(jobs),undefined,[observed]);
  expect(result.firstErrorLog).toMatchObject({
    seconds:32, head:'candidate', job:failed.name, jobLink:failed.html_url,
    location:observed.location, fragment:observed.fragment, possibleCause:observed.possibleCause,
    rerunCommand:observed.rerunCommand,
    runningAtError:[{jobId:failed.id,name:failed.name},{jobId:concurrent.id,name:concurrent.name}],
    unknownJobWindows:[{jobId:unknown.id,name:unknown.name},{jobId:beforeRun.id,name:beforeRun.name}], jobSnapshotComplete:true,
  });
  expect(summarizeRun(run,jobs,undefined,[{
    run:run.id, attempt:1, jobId:failed.id, kind:'first-error-log', at:t(33),
  }]).firstErrorLog).toMatchObject({ location:null, fragment:null, possibleCause:null, rerunCommand:null, jobSnapshotComplete:false });
});
