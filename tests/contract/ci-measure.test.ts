import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
const require = createRequire(import.meta.url);
const { summarizeRun } = require('../../scripts/ci-measure.cjs');
const t = (seconds: number) => new Date(Date.UTC(2026,11,23,0,0,seconds)).toISOString();
const run = { id: 1, head_sha:'candidate', event:'pull_request', run_attempt:1, created_at:t(0), run_started_at:t(10), status:'completed', conclusion:'success' };
let jobId = 0;
const job = (name: string, start: number, end: number, conclusion = 'success') => ({
  id: ++jobId, run_id:run.id, head_sha:run.head_sha, run_attempt:run.run_attempt, name, started_at:t(start), completed_at:t(end), status:'completed', conclusion, steps:[],
});
it('accounts separately for queue, selected feedback, full result and overlapping runner occupation', () => {
  const result = summarizeRun(run, [
    {...job('Flash CI feedback (L2 only)',10,30), steps:[{name:'Early feedback (selected range)',conclusion:'success',completed_at:t(25)}]},
    job('CI / unit-1',20,50), job('CI / unit-2',20,40), job('Final CI result',50,60),
  ], [{start:t(10),end:t(25)},{start:t(20),end:t(30)}]);
  expect(result).toMatchObject({ queueSeconds:10, selectedFeedback:{result:'success',seconds:25},finalCompleteSeconds:60,
    totalCompletedJobSpanSeconds:60, peakCompletedJobConcurrency:3, completedRunnerMinutes:80/60, agentBlockedSeconds:20 });
});
it('does not report expanded scope or a failed/cancelled/incomplete run as verified speedup', () => {
  const failed = {...job('CI / unit-1',20,30,'failure'),steps:[{name:'Execute assigned checks',conclusion:'failure',completed_at:t(29)}]};
  const result = summarizeRun({...run, status:'in_progress', conclusion:null}, [
    {...job('Flash CI feedback (L2 only)',10,20),steps:[{name:'Scope expanded to complete checks',conclusion:'success',completed_at:t(18)}]},
    failed, {...job('CI / unit-2',20,40),status:'in_progress',completed_at:null},
  ]);
  expect(result).toMatchObject({ selectedFeedback:null, finalCompleteSeconds:null, totalCompletedJobSpanSeconds:null, conclusion:null,
    firstFailedCheckCompletion:{job:'CI / unit-1',step:'Execute assigned checks',seconds:29}, completedRunnerMinutes:20/60,
    unfinishedJobs:['CI / unit-2'] });
});

it('rejects wrong run, attempt and truncated snapshots; retry timing is explicitly cumulative', () => {
  const final = job('Final CI result',50,60);
  expect(() => summarizeRun(run,{total_count:2,jobs:[final]})).toThrow(/incomplete/i);
  expect(() => summarizeRun(run,[{...final,run_id:2}])).toThrow(/mismatched/i);
  expect(() => summarizeRun(run,[{...final,head_sha:'different'}])).toThrow(/mismatched/i);
  expect(() => summarizeRun(run,[job('CI / unit-1',20,30)])).toThrow(/missing its Final/);
  const retry = summarizeRun({...run,run_attempt:2},[{...final,run_attempt:2}]);
  expect(retry).toMatchObject({queueSeconds:null,finalCompleteSeconds:null,cumulativeRetryFinalSeconds:60,agentBlockedSeconds:null});
});

it('counts a scope-expansion validation failure without claiming selected feedback', () => {
  const expanded = {...job('Flash CI feedback (L2 only)',10,25,'failure'),steps:[{name:'Scope expanded to complete checks',conclusion:'failure',completed_at:t(24)}]};
  const result = summarizeRun({...run,conclusion:'failure'},[expanded,job('Final CI result',50,60,'failure')]);
  expect(result).toMatchObject({selectedFeedback:null,firstFailedCheckCompletion:{seconds:24},finalCompleteSeconds:null});
});
