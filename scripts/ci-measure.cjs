const { readFileSync } = require('node:fs');

const time = value => {
  const result = Date.parse(value ?? '');
  return Number.isFinite(result) ? result : null;
};
const seconds = (end, start) => end === null || start === null || end < start ? null : (end - start) / 1000;
const feedbackStep = 'Early feedback (selected range)';
const verificationStep = /^(Early feedback \(selected range\)|Scope expanded to complete checks|Typecheck|Lint|Unit tests|Integration tests|Build|Execute assigned checks|Validate diff whitespace|Validate documentation links|Verify complete matrix coverage)/;

function blockedSeconds(intervals) {
  if (intervals === undefined) return null;
  const ranges = intervals.map(({ start, end }) => ({ start:time(start), end:time(end) }));
  if (ranges.some(x => x.start === null || x.end === null || x.end < x.start)) throw Error('Invalid Agent blocked-time interval');
  ranges.sort((a,b) => a.start-b.start);
  let span = 0, end = null;
  for (const range of ranges) {
    span += Math.max(0, range.end - Math.max(range.start, end ?? range.start));
    end = Math.max(end ?? range.end, range.end);
  }
  return span / 1000;
}

function summarizeRun(run, payload, blocked) {
  const jobs = Array.isArray(payload) ? payload : payload.jobs;
  if (!Array.isArray(jobs) || !run.id || !run.head_sha || !Number.isInteger(run.run_attempt)) throw Error('Missing run or job identity');
  if (!Array.isArray(payload) && payload.total_count !== jobs.length) throw Error('Incomplete GitHub jobs response; include all pages');
  if (new Set(jobs.map(job => job.id)).size !== jobs.length || jobs.some(job => !job.id ||
      job.run_id !== run.id || job.head_sha !== run.head_sha || job.run_attempt !== run.run_attempt)) throw Error('Mismatched or duplicate job identity');
  const created = time(run.created_at), started = time(run.run_started_at);
  // API snapshots may be incomplete: never publish a complete result or length
  // for a running/queued/cancelled-with-pending-jobs snapshot.
  const active = jobs.filter(job => job.status !== 'completed' && job.status !== 'skipped');
  const final = jobs.find(job => job.name === 'Final CI result');
  const intervals = jobs.flatMap(job => {
    const start = time(job.started_at), end = time(job.completed_at);
    return start !== null && end !== null && end >= start ? [{ start, end }] : [];
  });
  const terminal = run.status === 'completed' && active.length === 0;
  if (terminal && run.conclusion === 'success' && (!final || final.status !== 'completed' || final.conclusion !== 'success')) throw Error('Successful run missing its Final CI result');
  const firstAttempt = run.run_attempt === 1;
  const allFinished = intervals.length ? Math.max(...intervals.map(x => x.end)) : null;
  const completions = jobs.flatMap(job => (job.steps ?? []).map(step => ({ job: job.name, step: step.name, conclusion: step.conclusion, at: time(step.completed_at) }))).filter(x => x.at !== null);
  const feedback = completions.filter(x => x.step === feedbackStep && ['success', 'failure'].includes(x.conclusion)).sort((a,b) => a.at - b.at)[0];
  const failure = completions.filter(x => x.conclusion === 'failure' && verificationStep.test(x.step)).sort((a,b) => a.at - b.at)[0];
  const points = intervals.flatMap(({ start, end }) => start === end ? [] : [{ at:start, delta:1 },{ at:end, delta:-1 }]).sort((a,b) => a.at-b.at || a.delta-b.delta);
  let concurrent = 0, peak = 0;
  for (const p of points) { concurrent += p.delta; peak = Math.max(peak, concurrent); }
  return {
    run: run.id, head: run.head_sha ?? null, event: run.event ?? null, attempt: run.run_attempt ?? null,
    status: run.status, conclusion: terminal ? run.conclusion : null,
    timingOrigin: firstAttempt ? 'initial trigger' : 'initial trigger (includes previous attempts)',
    queueSeconds: firstAttempt ? seconds(started, created) : null,
    totalCompletedJobSpanSeconds: terminal ? seconds(allFinished, created) : null,
    finalCompleteSeconds: terminal && firstAttempt && final?.conclusion === 'success' ? seconds(time(final.completed_at), created) : null,
    cumulativeRetryFinalSeconds: terminal && !firstAttempt && final?.conclusion === 'success' ? seconds(time(final.completed_at), created) : null,
    agentBlockedSeconds: blockedSeconds(blocked),
    selectedFeedback: feedback ? { result: feedback.conclusion, seconds: seconds(feedback.at, created) } : null,
    firstFailedCheckCompletion: failure ? { job: failure.job, step: failure.step, seconds: seconds(failure.at, created) } : null,
    // Occupancy from completed jobs only. Overlap counts on separate machines;
    // prior attempts/other cancelled runs require their own exported job records.
    completedRunnerMinutes: intervals.reduce((sum,x) => sum + x.end-x.start,0) / 60000,
    peakCompletedJobConcurrency: peak,
    unfinishedJobs: active.map(job => job.name),
    jobs: jobs.map(job => ({ name:job.name, result:job.conclusion ?? null, seconds:seconds(time(job.completed_at),time(job.started_at)) })),
  };
}

if (require.main === module) {
  const [runPath, jobsPath, blockedPath] = process.argv.slice(2);
  if (!runPath || !jobsPath) throw Error('Usage: pnpm ci:measure <workflow-run.json> <workflow-jobs.json> [agent-blocked-intervals.json]');
  const run = JSON.parse(readFileSync(runPath,'utf8'));
  const data = JSON.parse(readFileSync(jobsPath,'utf8'));
  console.log(JSON.stringify(summarizeRun(run, data, blockedPath ? JSON.parse(readFileSync(blockedPath,'utf8')) : undefined),null,2));
}

module.exports = { summarizeRun };
