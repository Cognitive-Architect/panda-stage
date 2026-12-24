const { readFileSync } = require('node:fs');
const { matrixPlan } = require('./ci-matrix.cjs');
const { summarizePhases } = require('./ci-timing.cjs');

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

function plannedScope(jobs) {
  const byName = new Map(jobs.map(job => [job.name, job]));
  const core = byName.get('Core CI'), final = byName.get('Final CI result'), route = byName.get('CI scope and plan');
  const ok = (job, name) => job?.steps?.some(step => step.name === name && step.conclusion === 'success');
  const jobOk = job => job?.status === 'completed' && job.conclusion === 'success';
  const serialChecks = ['Typecheck', 'Lint', 'Unit tests', 'Integration tests', 'Build'];
  if (byName.size !== jobs.length || !core || !final) return { known: false, reason: 'Missing or duplicate Core/Final job' };
  if (jobs.some(job => !['CI scope and plan', 'Core CI', 'Final CI result', 'Flash CI feedback (L2 only)'].includes(job.name) && !job.name.startsWith('CI / '))) {
    return { known: false, reason: 'Unexpected job outside recognized CI plan' };
  }
  if (!route) {
    if (jobs.some(job => job.name.startsWith('CI / '))) return { known: false, reason: 'Matrix jobs missing their routing plan' };
    // Historical original serial workflow before route/matrix separation.
    const present = serialChecks.every(name => core.steps?.some(step => step.name === name));
    const docs = ok(core, 'Validate documentation links') && serialChecks.every(name => core.steps?.some(step => step.name === name && step.conclusion === 'skipped'));
    if (docs) return { known: true, layout: 'legacy-docs', successful: jobOk(core) && ok(core,'Validate diff whitespace') };
    if (present) return { known: true, layout: 'legacy-serial', successful: jobOk(core) && ok(core,'Validate diff whitespace') && serialChecks.every(name => ok(core, name)) };
    return { known: false, reason: 'No evidence of applicable complete legacy checks' };
  }
  const matrixJobs = jobs.filter(job => job.name.startsWith('CI / '));
  // A successful docs-only marker is emitted only after route/link/whitespace
  // validation. Merely missing matrix jobs is never evidence of docs-only.
  if (ok(route, 'Confirm docs-only scope')) {
    if (matrixJobs.some(job => job.conclusion !== 'skipped')) return { known: false, reason: 'Docs-only marker conflicts with matrix jobs' };
    return { known: true, layout: 'docs', successful: jobOk(route) && ok(route, 'Validate diff whitespace') && ok(route, 'Validate documentation links') };
  }
  const names = matrixJobs.map(job => job.name.slice('CI / '.length)).sort();
  const layout = ['1','4','8','16'].find(value => {
    const expected = matrixPlan(value).map(task => task.id).sort();
    return expected.length === names.length && expected.every((name, i) => name === names[i]);
  });
  if (!layout) return { known: false, reason: 'Incomplete or unknown planned matrix layout' };
  const routeOk = jobOk(route) && ok(route, 'Validate diff whitespace') && ok(route, 'Plan complete verification');
  const successful = layout === '1'
    ? routeOk && jobOk(matrixJobs[0]) && serialChecks.every(name => ok(matrixJobs[0], name + ' (serial compatibility)'))
    : routeOk && matrixJobs.every(job => jobOk(job) && ok(job, 'Execute assigned checks') && ok(job, 'Publish compact coverage receipt')) && ok(core, 'Verify complete matrix coverage');
  return { known: true, layout, successful };
}

// gh api --paginate --slurp produces a JSON array of page objects. A
// flat historical array is still accepted, but cannot prove completeness.
function jobSnapshot(payload) {
  const pages = Array.isArray(payload) && payload.length && payload.every(page => Array.isArray(page.jobs)) ? payload : payload?.pages;
  if (!Array.isArray(pages)) return { jobs: Array.isArray(payload) ? payload : payload?.jobs,
    total: Array.isArray(payload) ? null : payload?.total_count };
  const total = pages[0]?.total_count;
  const byId = new Map();
  for (const page of pages) {
    if (!Array.isArray(page.jobs) || page.total_count !== total) throw Error('Inconsistent jobs pagination');
    for (const job of page.jobs) {
      if (byId.has(job.id) && JSON.stringify(byId.get(job.id)) !== JSON.stringify(job)) throw Error('Conflicting duplicate job identity across pages');
      byId.set(job.id, job);
    }
  }
  return { jobs: [...byId.values()], total };
}

function reportedObservations(run, jobs, observations, created, paginationComplete) {
  if (observations === undefined) return { firstErrorLog: null, agentReceivedFeedback: null };
  if (!Array.isArray(observations)) throw Error('Invalid feedback observations');
  const allowed = ['first-error-log', 'agent-received-feedback'];
  const entries = observations.flatMap(item => {
    const job = jobs.find(job => job.id === item.jobId);
    if (item.run !== run.id || item.attempt !== run.run_attempt || !job ||
      !allowed.includes(item.kind)) throw Error('Feedback observation identity mismatch');
    const at = time(item.at), start = time(job.started_at), end = time(job.completed_at);
    const elapsed = seconds(at, created);
    // A log must fall within its own job, not merely within the workflow.
    // Missing or contradictory timestamps cannot establish an observation.
    // Feedback delivery can lag job completion; it is not a log timestamp.
    if (job.conclusion === 'skipped' || job.status === 'skipped' || elapsed === null || seconds(start, created) === null || seconds(at, start) === null ||
      seconds(end, start) === null || (item.kind === 'first-error-log' && at > end)) return [];
    return [{ ...item, seconds: elapsed }];
  }).sort((a,b) => a.seconds - b.seconds);
  const first = entries.find(item => item.kind === allowed[0]);
  let firstErrorLog = null;
  if (first) {
    const job = jobs.find(job => job.id === first.jobId);
    const at = time(first.at);
    const runningAtError = [], unknownJobWindows = [];
    for (const other of jobs) {
      if (other.conclusion === 'skipped' || other.status === 'skipped') continue;
      const start = time(other.started_at), end = time(other.completed_at);
      const identity = { jobId: other.id, name: other.name };
      if (seconds(start, created) === null || seconds(end, start) === null) {
        // A missing boundary cannot prove that a task was running at the
        // observed instant; a known future start rules it out.
        if (start === null || end !== null || start <= at) unknownJobWindows.push(identity);
      } else if (start <= at && at < end) runningAtError.push(identity);
    }
    const text = value => typeof value === 'string' && value.trim() ? value : null;
    // Diagnostic details are supplied observations, not inferred from elapsed
    // time. Preserve the original fragment and command; unknown stays null.
    firstErrorLog = { ...first, head: run.head_sha, job: job.name, jobLink: job.html_url ?? null,
      location: text(first.location), fragment: text(first.fragment), possibleCause: text(first.possibleCause),
      rerunCommand: Array.isArray(first.rerunCommand) && first.rerunCommand.length &&
        first.rerunCommand.every(arg => typeof arg === 'string') ? first.rerunCommand : text(first.rerunCommand),
      runningAtError, unknownJobWindows, jobSnapshotComplete: paginationComplete };
  }
  return { firstErrorLog,
    agentReceivedFeedback: entries.find(item => item.kind === allowed[1]) ?? null };
}

function summarizeRun(run, payload, blocked, observations) {
  const { jobs, total } = jobSnapshot(payload);
  if (!Array.isArray(jobs) || !run.id || !run.head_sha || !Number.isInteger(run.run_attempt)) throw Error('Missing run or job identity');
  const paginationComplete = Number.isInteger(total) && total === jobs.length;
  const coverage = plannedScope(jobs);
  if (new Set(jobs.map(job => job.id)).size !== jobs.length || jobs.some(job => !job.id ||
      job.run_id !== run.id || job.head_sha !== run.head_sha || job.run_attempt !== run.run_attempt)) throw Error('Mismatched or duplicate job identity');
  const created = time(run.created_at), started = time(run.run_started_at);
  // API snapshots may be incomplete: never publish a complete result or length
  // for a running/queued/cancelled-with-pending-jobs snapshot.
  const active = jobs.filter(job => job.status !== 'completed' && job.status !== 'skipped');
  const final = jobs.find(job => job.name === 'Final CI result');
  const intervals = jobs.flatMap(job => {
    if (job.status !== 'completed' || job.conclusion === 'skipped') return [];
    const start = time(job.started_at), end = time(job.completed_at);
    return start !== null && end !== null && end >= start ? [{ start, end }] : [];
  });
  const terminal = run.status === 'completed' && active.length === 0;
  const missingTimes = jobs.filter(job => job.conclusion !== 'skipped' &&
    seconds(time(job.completed_at), time(job.started_at)) === null).map(job => job.name);
  const completeData = terminal && paginationComplete && coverage.known && missingTimes.length === 0;
  const finalSucceeded = final?.status === 'completed' && final.conclusion === 'success';
  const coreSucceeded = jobs.some(job => job.name === 'Core CI' && job.status === 'completed' && job.conclusion === 'success');
  const eligible = completeData && run.conclusion === 'success' && coreSucceeded && finalSucceeded &&
    coverage.successful && seconds(time(final.completed_at), created) !== null && jobs.every(job => ['success','skipped'].includes(job.conclusion));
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
    status: run.status, conclusion: run.status === 'completed' ? run.conclusion : null,
    paginationComplete, scope: coverage, completeData, eligibleForSuccessComparison: eligible,
    missingTimestamps: missingTimes,
    incompleteReasons: [
      ...(!paginationComplete ? ['Jobs pagination not proven complete'] : []),
      ...(!coverage.known ? [coverage.reason] : []),
      ...(!terminal ? ['Run or jobs not terminal'] : []),
      ...(missingTimes.length ? ['Missing job timestamps'] : []),
    ],
    timingOrigin: firstAttempt ? 'initial trigger' : 'initial trigger (includes previous attempts)',
    queueSeconds: firstAttempt ? seconds(started, created) : null,
    totalCompletedJobSpanSeconds: completeData && firstAttempt ? seconds(allFinished, created) : null,
    observedFinalSuccessFromInitialTriggerSeconds: finalSucceeded ? seconds(time(final.completed_at), created) : null,
    finalCompleteSeconds: eligible && firstAttempt ? seconds(time(final.completed_at), created) : null,
    cumulativeRetryFinalSeconds: eligible && !firstAttempt ? seconds(time(final.completed_at), created) : null,
    agentBlockedSeconds: blockedSeconds(blocked),
    selectedFeedback: feedback ? { result: feedback.conclusion, seconds: seconds(feedback.at, created) } : null,
    ...reportedObservations(run, jobs, observations, created, paginationComplete),
    firstFailedCheckCompletion: failure ? { job: failure.job, step: failure.step, seconds: seconds(failure.at, created) } : null,
    // Occupancy from completed jobs only. Overlap counts on separate machines;
    // prior attempts/other cancelled runs require their own exported job records.
    observedRunnerMinutes: intervals.reduce((sum,x) => sum + x.end-x.start,0) / 60000,
    observedPeakConcurrency: peak,
    completedRunnerMinutes: completeData && firstAttempt ? intervals.reduce((sum,x) => sum + x.end-x.start,0) / 60000 : null,
    peakCompletedJobConcurrency: completeData && firstAttempt ? peak : null,
    phaseBreakdown: summarizePhases(jobs, completeData),
    unfinishedJobs: active.map(job => job.name),
    jobs: jobs.map(job => ({ name:job.name, result:job.conclusion ?? null, seconds:seconds(time(job.completed_at),time(job.started_at)) })),
  };
}

if (require.main === module) {
  const [runPath, jobsPath, blockedPath, observationsPath] = process.argv.slice(2);
  if (!runPath || !jobsPath) throw Error('Usage: pnpm ci:measure <workflow-run.json> <workflow-jobs.json> [agent-blocked-intervals.json] [observed-feedback.json]');
  const run = JSON.parse(readFileSync(runPath,'utf8'));
  const data = JSON.parse(readFileSync(jobsPath,'utf8'));
  console.log(JSON.stringify(summarizeRun(run, data, blockedPath ? JSON.parse(readFileSync(blockedPath,'utf8')) : undefined, observationsPath ? JSON.parse(readFileSync(observationsPath,'utf8')) : undefined),null,2));
}

module.exports = { summarizeRun };
