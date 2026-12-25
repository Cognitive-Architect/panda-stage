const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } = require('node:fs');
const path = require('node:path');
const { totalmem, tmpdir } = require('node:os');
const { summarizeShardBalance } = require('./ci-timing.cjs');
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

function summarizeReceipts(layout, candidate, receipts, readProblems = [], jobStatuses = []) {
  const expected = matrixPlan(layout);
  const problems = [...readProblems], tasks = [];
  const manifests = {}, observed = { unit: [], integration: [] };
  const counts = { unit: { passed: 0, skipped: 0 }, integration: { passed: 0, skipped: 0 } };
  const skips = [], caseIds = new Set();
  let elapsedMs = 0;
  const expectedIds = new Set(expected.map(task => task.id));
  const label = value => typeof value === 'string' ? value : 'unknown';
  const validFiles = value => Array.isArray(value) && value.length > 0 && value.every(file =>
    typeof file === 'string' && file.startsWith('tests/') && !file.split('/').includes('..') && !/[\\\0\r\n]/.test(file));
  for (const receipt of receipts) if (!expectedIds.has(receipt?.id)) problems.push(`Unexpected or malformed matrix receipt: ${label(receipt?.id)}`);
  for (const task of expected) {
    const matches = receipts.filter(r => r?.id === task.id);
    const taskStatus = { id: task.id, status: 'success', checks: [] };
    const actual = jobStatuses.filter(job => job?.name === `CI / ${task.id}`);
    if (actual.length === 1) taskStatus.jobConclusion = actual[0].conclusion ?? actual[0].status ?? 'unknown';
    tasks.push(taskStatus);
    if (matches.length !== 1) {
      taskStatus.status = matches.length ? 'invalid' : 'missing';
      problems.push(`${matches.length ? 'Duplicated' : 'Missing'} matrix receipt: ${task.id}`);
      taskStatus.checks = task.commands.map(command => ({ command, status: 'missing' }));
      continue;
    }
    const receipt = matches[0];
    if (receipt.source) taskStatus.source = { runId:receipt.source.runId, attempt:receipt.source.attempt,
      jobId:actual.length === 1 ? (actual[0].id ?? null) : null, artifact:receipt.artifactName ?? null,
      candidate:receipt.candidate, tree:receipt.source.tree, head:receipt.source.head, base:receipt.source.base };
    if (receipt.candidate !== candidate || receipt.platform !== 'win32' || !Array.isArray(receipt.results) ||
        !Number.isFinite(receipt.elapsedMs) || receipt.elapsedMs < 0) {
      taskStatus.status = 'invalid';
      problems.push(`Invalid receipt: ${task.id}`);
      taskStatus.checks = task.commands.map(command => ({ command, status: 'unverified' }));
      continue;
    }
    elapsedMs += receipt.elapsedMs;
    taskStatus.elapsedMs = receipt.elapsedMs;
    for (const result of receipt.results) {
      if (!task.commands.includes(result?.command)) {
        taskStatus.status = 'invalid';
        problems.push(`Unexpected check in ${task.id}: ${label(result?.command)}`);
      }
    }
    for (const command of task.commands) {
      const matches = receipt.results.filter(r => r?.command === command);
      const result = matches[0];
      const check = { command, status: result?.status ?? 'missing' };
      if (Number.isFinite(result?.elapsedMs)) check.elapsedMs = result.elapsedMs;
      taskStatus.checks.push(check);
      if (matches.length !== 1 || result.status !== 'success') {
        check.status = matches.length > 1 ? 'invalid' : matches.length === 0 ? 'missing' :
          ['failure','cancelled','skipped'].includes(result.status) ? result.status : 'invalid';
        taskStatus.status = 'incomplete';
        if (result?.error) check.error = result.error;
        if (result?.diagnostic) check.diagnostic = result.diagnostic;
        problems.push(`${matches.length > 1 ? 'Duplicated' : 'Missing or failed'} check: ${command} (${check.status})`);
        continue;
      }
      try {
        const match = /^(unit|integration):(\d+)\/(\d+)$/.exec(command);
        if (!match) continue;
        const [, suite, index] = match;
        if (!validFiles(result.files)) throw Error(`No verified test files: ${command}`);
        if (index === '1' && !validFiles(result.manifest)) throw Error(`No expected file manifest: ${suite}`);
        const validated = verifyCaseCoverage(result.cases, result.files);
        if (result.passed !== validated.passed || result.skipped !== validated.skipped) throw Error(`Case totals disagree: ${command}`);
        const keys = result.cases.map(row => `${suite}:${row.id}`);
        if (keys.some(key => caseIds.has(key))) throw Error(`Duplicated case coverage: ${command}`);
        for (const key of keys) caseIds.add(key);
        if (index === '1') manifests[suite] = result.manifest;
        observed[suite].push(...result.files);
        counts[suite].passed += validated.passed;
        counts[suite].skipped += validated.skipped;
        skips.push(...validated.skips.map(item => `${suite}: ${item}`));
        check.files = result.files.length;
        check.passed = validated.passed;
        check.skipped = validated.skipped;
      } catch (error) {
        check.status = 'invalid'; check.error = error.message;
        taskStatus.status = 'incomplete';
        problems.push(error.message);
      }
    }
  }
  for (const suite of suites) {
    if (!counts[suite].passed) problems.push(`No required ${suite} cases executed; complete coverage unavailable`);
    const manifest = manifests[suite];
    const files = observed[suite];
    const sortedManifest = manifest ? [...manifest].sort() : [];
    if (!manifest || new Set(manifest).size !== manifest.length || new Set(files).size !== files.length ||
      files.length !== manifest.length || [...files].sort().some((file, index) => file !== sortedManifest[index])) {
      problems.push(`Missing or duplicated ${suite} file coverage`);
    }
  }
  const complete = problems.length === 0;
  // This is a performance observation only. A missing or malformed timing
  // sample cannot change the original native coverage verdict.
  let shardBalanceComparison;
  try { shardBalanceComparison = summarizeShardBalance(complete, candidate, receipts); }
  catch { shardBalanceComparison = { kind:'unavailable', reason:'Timing comparison unavailable' }; }
  return { complete, problems, tasks, counts, skips, shardBalanceComparison,
    files: Object.fromEntries(suites.map(suite => [suite, observed[suite].length])),
    expectedFiles: Object.fromEntries(suites.map(suite => [suite, manifests[suite]?.length ?? null])),
    executionMinutes: elapsedMs / 60000 };
}

// A failed-job rerun may expose a new job ID for a retained successful job.
// Independently recorded execution/upload timestamps must prove that the
// latest entry represents the exact previous execution, not a new green job
// without an artifact. Missing or contradictory metadata retains the new
// attempt as owner; receipt/candidate checks below remain unchanged.
function retainedExecution(job, runId) {
  if (!job || job.status !== 'completed' || job.conclusion !== 'success' ||
      String(job.run_id) !== runId || !/^[a-f0-9]{40}$/i.test(job.head_sha ?? '') ||
      !Number.isSafeInteger(job.id) || job.id <= 0 || !Array.isArray(job.steps)) return null;
  const interval = (row, allowInstant = false) => {
    const start = Date.parse(row.started_at ?? ''), end = Date.parse(row.completed_at ?? '');
    return Number.isFinite(start) && Number.isFinite(end) && (end > start || allowInstant && end === start) ? [start,end] : null;
  };
  const timing = interval(job);
  if (!timing) return null;
  const executions = ['Execute assigned checks','Publish compact coverage receipt'].map(name => {
    const matches = job.steps.filter(step => step?.name === name);
    if (matches.length !== 1) return null;
    const step = matches[0], duration = interval(step, name === 'Publish compact coverage receipt');
    if (step.status !== 'completed' || step.conclusion !== 'success' ||
        !Number.isSafeInteger(step.number) || !duration) return null;
    return [step.number,...duration];
  });
  if (!executions.every(Boolean)) return null;
  const [[executeNumber,executeStart,executeEnd],[publishNumber,publishStart,publishEnd]] = executions;
  if (executeNumber <= 0 || publishNumber <= executeNumber ||
      timing[0] > executeStart || executeEnd > publishStart || publishEnd > timing[1]) return null;
  return JSON.stringify([job.head_sha, timing, executions]);
}

function independentJobAttempts(jobs, runId) {
  const attempts = [...new Set(jobs.map(job => job.attempt))].sort((a,b) => a-b);
  const result = [];
  let previous = null;
  for (const attempt of attempts) {
    const entries = jobs.filter(job => job.attempt === attempt);
    const job = entries.length === 1 ? entries[0] : null;
    const execution = retainedExecution(job,runId);
    // Do not bridge ambiguity, a missing preceding attempt, or an intervening
    // failed/new execution. Each observed copy is compared to the immediate
    // previous authoritative entry, including any intervening retained copies.
    if (!(execution && previous?.attempt === attempt-1 && previous.execution === execution)) result.push(...entries);
    previous = job ? {attempt,execution} : null;
  }
  return result;
}

// The artifact name identifies the producer attempt; the job API determines
// which attempt actually owns each task. A rerun must not select an earlier
// green receipt for a task that ran again and failed or produced no receipt.
function resolveAttemptReceipts(layout, receipts, jobStatuses, runId, attempt, unreadable = []) {
  const selected = [], problems = [], statuses = [], priorAttempts = [];
  const expected = matrixPlan(layout), ids = new Set(expected.map(task => task.id));
  const targets = new Map();
  for (const task of expected) {
    const matchingJobs = independentJobAttempts(jobStatuses.filter(j => j?.name === `CI / ${task.id}` &&
      Number.isInteger(j.attempt) && j.attempt >= 1 && j.attempt <= attempt),runId);
    const latest = Math.max(0, ...matchingJobs.map(j => j.attempt));
    const owners = matchingJobs.filter(j => j.attempt === latest);
    if (owners.length > 1) problems.push(`Ambiguous job attempt: ${task.id}`);
    if (owners.length === 1) statuses.push(owners[0]);
    // With unavailable supplemental jobs API, same-attempt receipts remain
    // usable under the existing checks-result gate, never older-attempt ones.
    targets.set(task.id,{ target:latest || attempt, owner:owners[0], ambiguous:owners.length > 1 });
  }
  const artifactIdentity = name => {
    if (typeof name !== 'string') return null;
    const match = /^flash-ci-(.+)-a([1-9]\d*)$/.exec(name);
    if (!match || !targets.has(match[1])) return null;
    return {id:match[1],attempt:Number(match[2]),artifact:name};
  };
  const historicalArtifact = name => {
    const identity = artifactIdentity(name);
    return identity && identity.attempt < targets.get(identity.id).target ? identity : null;
  };
  const invalid = new Set(), valid = [];
  function contradictsLatest(id, observedAttempt) {
    if (!targets.has(id) || !Number.isInteger(observedAttempt) || observedAttempt <= targets.get(id).target) return false;
    problems.push(`Newer artifact contradicts job attempt listing: ${id} (attempt ${observedAttempt})`);
    invalid.add(id);
    return true;
  }
  for (const receipt of receipts) {
    const id = receipt?.id, source = receipt?.source, named = artifactIdentity(receipt?.artifactName);
    // A stale jobs API must not turn newer evidence (even a failed or
    // unreadable receipt) into an apparently untouched earlier green task.
    const newerName = named && contradictsLatest(named.id,named.attempt);
    const newerSource = source?.runId === runId && contradictsLatest(id,source.attempt);
    if (newerName || newerSource) { invalid.add(id); continue; }
    if (!ids.has(id) || source?.runId !== runId || !Number.isInteger(source.attempt) ||
        source.attempt < 1 || source.attempt > attempt ||
        (receipt.artifactName && receipt.artifactName !== `flash-ci-${id}-a${source.attempt}`)) {
      const older = historicalArtifact(receipt?.artifactName);
      if (older) priorAttempts.push({...older,status:'unverified'});
      else {
        problems.push(`Unbound matrix artifact: ${typeof id === 'string' ? id : 'unknown'}`);
        invalid.add(id);
      }
    } else if (source.attempt < targets.get(id).target) {
      priorAttempts.push({id,attempt:source.attempt,artifact:receipt.artifactName ?? null,
        candidate:receipt.candidate,checks:Array.isArray(receipt.results) ? receipt.results.map(result => ({
          command:result?.command,status:result?.status,error:typeof result?.error === 'string' ? result.error.slice(0,500) : undefined,
        })) : [],jobConclusion:jobStatuses.find(job => job.name === `CI / ${id}` && job.attempt === source.attempt)?.conclusion ?? 'unknown'});
    } else valid.push(receipt);
  }
  for (const item of unreadable) {
    const identity = artifactIdentity(item.name);
    if (identity) contradictsLatest(identity.id,identity.attempt);
    const older = historicalArtifact(item.name);
    if (older) priorAttempts.push({...older,status:'unreadable'});
    else problems.push(item.problem);
  }
  // Retain authenticated failure/cancellation evidence even when the job
  // never uploaded its artifact. This is diagnostic and does not count as
  // coverage or invalidate a later complete independent result.
  for (const job of jobStatuses) {
    const id = typeof job?.name === 'string' && job.name.startsWith('CI / ') ? job.name.slice(5) : null;
    if (!targets.has(id) || !Number.isInteger(job.attempt) || job.attempt < 1 || job.attempt >= targets.get(id).target) continue;
    const previous = priorAttempts.find(row => row.id === id && row.attempt === job.attempt);
    const metadata = {jobId:job.id ?? null,jobStatus:job.status ?? 'unknown',jobConclusion:job.conclusion ?? 'unknown'};
    if (previous) Object.assign(previous,metadata);
    else priorAttempts.push({id,attempt:job.attempt,artifact:null,status:'missing-artifact',...metadata});
  }
  for (const task of expected) {
    const { target,owner,ambiguous } = targets.get(task.id);
    if (invalid.has(task.id) || ambiguous) continue;
    const matches = valid.filter(r => r.id === task.id && r.source.attempt === target);
    if (matches.length !== 1) { problems.push(`Missing or duplicated attempt ${target} receipt: ${task.id}`); continue; }
    const receipt = matches[0];
    if (target < attempt && (!owner || owner.status !== 'completed' || owner.conclusion !== 'success')) {
      problems.push(`Retained job attempt ${target} is not independently completed and successful: ${task.id}`);
      continue;
    }
    if (owner && owner.conclusion !== 'success' &&
        (!Array.isArray(receipt.results) || receipt.results.every(r => r?.status === 'success'))) {
      problems.push(`Job attempt ${target} is not successful: ${task.id} (${owner.conclusion ?? 'unknown'})`);
      continue;
    }
    selected.push(receipt);
  }
  return { receipts:selected, problems, statuses, priorAttempts };
}

const comparisonKeys = ['repository','repositoryId','prNumber','head','base','candidate','tree','draft','workflowRef'];
const crossContextKeys = ['repository','repositoryId','prNumber','draft','workflowRef'];
const candidateKeys = ['head','base','candidate','tree'];
const runtimeKeys = ['platform','arch','node','pnpm','typescript','eslint','imageOS','imageVersion','clean','nodeOptions'];
function exactFields(a, b, keys) {
  return Boolean(a && b) && keys.every(key => a[key] !== undefined && a[key] !== null && a[key] === b[key]);
}
function staticCommand(command) {
  return ['renderer-types','electron-types','lint'].includes(command);
}
function oneResult(receipt, task, command) {
  if (!receipt || receipt.id !== task.id || !Array.isArray(receipt.results) ||
      receipt.results.length !== task.commands.length ||
      task.commands.some(name => receipt.results.filter(r => r?.command === name).length !== 1)) return null;
  return receipt.results.find(r => r.command === command);
}

// Shadow only. Keep unknown inputs, rules, modes and lockfiles in scope.
// Neither tsc project nor ESLint consumes regular Markdown or docs images.
// Only lint reads the standalone ESLint config. These exclusions never
// change docs-only routing or authorize skipping a command.
function staticInputFingerprints(tree, expectedTree) {
  if (tree?.sha !== expectedTree || tree.truncated !== false || !Array.isArray(tree.tree)) return null;
  const seen = new Set(), entries = [];
  for (const entry of tree.tree) {
    if (typeof entry?.path !== 'string' || !entry.path || /[\\\0\r\n\uFFFD]/.test(entry.path) ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..') ||
        !/^[a-f0-9]{40}$/.test(entry.sha || '') || seen.has(entry.path)) return null;
    seen.add(entry.path);
    if (entry.type === 'tree' && entry.mode === '040000') continue;
    if (!(entry.type === 'blob' && ['100644','100755','120000'].includes(entry.mode)) &&
        !(entry.type === 'commit' && entry.mode === '160000')) return null;
    if (entry.mode === '100644' && entry.type === 'blob' &&
        (/\.md$/i.test(entry.path) ||
          /^docs\/.+\.(?:png|jpe?g|webp|gif|svg)$/i.test(entry.path))) continue;
    entries.push([entry.path,entry.mode,entry.type,entry.sha]);
  }
  if (!entries.length) return null;
  entries.sort((a,b)=>a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const digest = rows => rows.length ? createHash('sha256').update(JSON.stringify(rows)).digest('hex') : null;
  const lint = digest(entries);
  const typeInputs = entries.filter(([file, mode]) => file !== 'eslint.config.mjs' || mode !== '100644');
  const types = typeInputs.length === entries.length ? lint : digest(typeInputs);
  // The renderer project does not extend or reference the Electron project.
  const rendererInputs = typeInputs.filter(([file, mode]) => file !== 'tsconfig.electron.json' || mode !== '100644');
  const renderer = rendererInputs.length === typeInputs.length ? types : digest(rendererInputs);
  return {lint, 'renderer-types':renderer, 'electron-types':types};
}

// A cross-candidate source must still be an independently identified merge
// candidate and lie on known historical ancestry. A source-head or base
// change alone is not an input change; unknown/divergent ancestry is not proof.
function crossCandidateEvidence(source, context, client) {
  const identity = value => Object.fromEntries(candidateKeys.map(key=>[key,value[key]]));
  const result = {source:identity(source),current:identity(context),priorInputs:null,currentInputs:null};
  const withReason = reason => ({...result,reason});
  if (!exactFields(source,context,crossContextKeys) ||
      !candidateKeys.every(key=>/^[a-f0-9]{40}$/.test(source[key] || '') && /^[a-f0-9]{40}$/.test(context[key] || ''))) {
    return withReason('Prior PR, draft, workflow or candidate identity changed or is missing');
  }
  try {
    const commit = client.commit(source.candidate);
    if (commit?.sha !== source.candidate || commit.tree?.sha !== source.tree ||
        !Array.isArray(commit.parents) || commit.parents.length !== 2 ||
        commit.parents[0]?.sha !== source.base || commit.parents[1]?.sha !== source.head) {
      return withReason('Prior candidate tree or synthetic merge parents are not independently bound');
    }
    if ((source.head !== context.head && !client.isAncestor(source.head,context.head)) ||
        (source.base !== context.base && !client.isAncestor(source.base,context.base))) {
      return withReason('Prior source head or base ancestry is unknown or divergent');
    }
    result.priorInputs = staticInputFingerprints(client.tree(source.tree),source.tree);
    result.currentInputs = staticInputFingerprints(client.tree(context.tree),context.tree);
    if (!result.priorInputs || !result.currentInputs) return withReason('Complete independent Git input/rule evidence unavailable');
    return result;
  } catch { return withReason('Independent Git input/ancestry evidence unavailable within the shadow budget'); }
}

// Shadow only. Authenticated API metadata binds an artifact to a job/run, not
// the implementation semantics of a PR-controlled check script. This never
// authorizes reuse; all tasks remain in the actual plan. Current successful
// observations are required as the full-run counterpart to a shadow match.
function predictReuse(layout, context, currentReceipts, history, unavailable = null) {
  const execute = matrixPlan(layout);
  const tasks = [];
  for (const task of execute) {
    for (const command of task.commands) {
      const row = { id:task.id, command, state:'execute', reason:null };
      tasks.push(row);
      const current = currentReceipts.filter(r => r?.id === task.id);
      const observation = current.length === 1 ? current[0] : null;
      const observed = oneResult(observation, task, command);
      const currentScope = observation?.candidate === context.candidate && observation?.platform === 'win32' &&
        exactFields(observation.source,context,comparisonKeys) && observation.source.runId === context.runId &&
        Number.isInteger(observation.source.attempt) && Number.isInteger(context.attempt);
      if (currentScope && observed?.status === 'success' && observation.source.attempt < context.attempt) {
        row.state = 'native-retained';
        row.reason = 'Native successful earlier attempt retained; not a new observation or a shadow comparison';
        row.source = {runId:observation.source.runId,attempt:observation.source.attempt,candidate:observation.candidate};
        continue;
      }
      if (!staticCommand(command)) { row.reason = 'Requires real execution: test, build or platform-sensitive evidence'; continue; }
      if (!observed || observed.status !== 'success') { row.reason = `Current check ${observed?.status ?? 'missing'}; no earlier result covers it`; continue; }
      if (!currentScope || observation.source.attempt !== context.attempt) { row.reason = 'Current candidate, run attempt or PR context does not match'; continue; }
      const candidates = history.filter(h => h?.taskId === task.id || h?.receipt?.id === task.id)
        .sort((a,b) => (b.run?.runNumber ?? 0) - (a.run?.runNumber ?? 0) || (b.job?.attempt ?? 0) - (a.job?.attempt ?? 0));
      if (!candidates.length) { row.reason = unavailable || 'No prior independent job and artifact found'; continue; }
      const previous = candidates[0];
      row.source = { runId:previous.run?.id ?? null, runNumber:previous.run?.runNumber ?? null,
        attempt:previous.job?.attempt ?? null, jobId:previous.job?.id ?? null, artifactId:previous.artifact?.id ?? null,
        candidate:previous.receipt?.candidate ?? null, conclusion:previous.job?.conclusion ?? 'unknown' };
      if (candidates.length > 1 && previous.run?.runNumber === candidates[1].run?.runNumber && previous.job?.attempt === candidates[1].job?.attempt) {
        row.reason = 'Ambiguous prior source'; continue;
      }
      if (previous.job?.conclusion !== 'success') { row.reason = previous.job?.conclusion && previous.job.conclusion !== 'unknown' ? `Prior job ${previous.job.conclusion}; targeted retest required` : (previous.reason || 'Prior job status unknown'); continue; }
      if (!previous.sourceVerified) { row.reason = previous.reason || 'Prior source not independently verified by GitHub Actions metadata'; continue; }
      const source = previous.receipt?.source;
      if (source?.runId === observation.source.runId && source.attempt >= observation.source.attempt) {
        row.reason = 'Same or newer observation is not an independent historical source'; continue;
      }
      if (!exactFields(source, context, crossContextKeys) || source.runId !== previous.run?.id ||
          (previous.run?.head && source.head !== previous.run.head) ||
          source.attempt !== previous.job?.attempt || previous.receipt.candidate !== source.candidate || previous.receipt.platform !== 'win32' ||
          previous.job.name !== `CI / ${task.id}` || previous.artifact.name !== `flash-ci-${task.id}-a${source.attempt}`) {
        row.reason = 'Prior PR, source head, candidate, workflow or attempt is unbound'; continue;
      }
      const sameCandidate = exactFields(source,context,comparisonKeys);
      if (!sameCandidate) {
        const evidence = previous.crossCandidate;
        const priorFingerprint = evidence?.priorInputs?.[command], currentFingerprint = evidence?.currentInputs?.[command];
        if (!exactFields(evidence?.source,source,candidateKeys) || !exactFields(evidence?.current,context,candidateKeys) ||
            !/^[a-f0-9]{64}$/.test(priorFingerprint || '') || priorFingerprint !== currentFingerprint) {
          row.reason = evidence?.reason || 'Static inputs, dependencies or check rules changed or unavailable'; continue;
        }
        row.comparison = {source:evidence.source,current:evidence.current,priorFingerprint,currentFingerprint};
      }
      if (oneResult(previous.receipt, task, command)?.status !== 'success') { row.reason = 'Prior task selection or check result differs'; continue; }
      const actual = observation.source.runtime, prior = source.runtime;
      if (actual?.clean !== true || actual.platform !== 'win32' ||
          runtimeKeys.some(key => key !== 'nodeOptions' && key !== 'clean' && !actual[key]) ||
          !exactFields(actual, prior, runtimeKeys)) {
        row.reason = 'Actual toolchain, runner environment or clean inputs missing or changed'; continue;
      }
      row.state = 'shadow-match';
      row.reason = (sameCandidate ? 'Same-candidate static comparison agrees' : 'Cross-candidate static comparison agrees for independently matched command Git inputs and rules') +
        '; check-rule trust and net benefit not authorized, full execution retained';
    }
  }
  return { mode:'shadow-only', context, execute, authorizedReuse:[], tasks };
}

function candidateContext(candidate) {
  const p = process.env;
  let tree = null;
  try { tree = git('rev-parse', `${candidate}^{tree}`); } catch { /* shadow unavailable */ }
  return { repository:p.GITHUB_REPOSITORY ?? null, repositoryId:p.GITHUB_REPOSITORY_ID ?? null,
    prNumber:Number(p.CI_PR_NUMBER) || null, head:p.CI_PR_HEAD || null, base:p.CI_PR_BASE || null, candidate,
    tree, draft:p.CI_PR_DRAFT === 'true', workflowRef:p.GITHUB_WORKFLOW_REF ?? null, runId:p.GITHUB_RUN_ID ?? null, attempt:Number(p.GITHUB_RUN_ATTEMPT) || null };
}

function receiptSource(candidate) {
  if (process.env.GITHUB_ACTIONS !== 'true') return undefined;
  const version = name => {
    try { return JSON.parse(readFileSync(path.join(root,'node_modules',name,'package.json'),'utf8')).version; }
    catch { return null; }
  };
  const p = process.env;
  let clean = false;
  try { clean = git('status','--porcelain','--untracked-files=all') === ''; } catch { /* shadow unavailable */ }
  return { ...candidateContext(candidate), runId:p.GITHUB_RUN_ID ?? null, attempt:Number(p.GITHUB_RUN_ATTEMPT),
    runtime:{ platform:process.platform, arch:process.arch, node:process.version,
      pnpm:/\bpnpm\/([^ ]+)/.exec(p.npm_config_user_agent || '')?.[1] ?? null,
      typescript:version('typescript'), eslint:version('eslint'), imageOS:p.ImageOS ?? null, imageVersion:p.ImageVersion ?? null,
      clean, nodeOptions:createHash('sha256').update(p.NODE_OPTIONS ?? '').digest('hex') } };
}

function verifyReceipts(layout, candidate, receipts) {
  const summary = summarizeReceipts(layout, candidate, receipts);
  if (!summary.complete) throw Error(summary.problems.join('\n'));
  return summary;
}

function pnpm(args, capture = false, extraEnv = {}) {
  // Invoked through pnpm run, using the actual package manager JS entry rather
  // than a shell interpolation (also works with Windows .cmd launchers).
  const manager = process.env.npm_execpath;
  if (!manager) throw Error('Run via pnpm ci:matrix-job');
  const jsEntry = /\.(?:c|m)?js$/i.test(manager);
  const result = spawnSync(jsEntry ? process.execPath : manager, jsEntry ? [manager, ...args] : args, {
    cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', maxBuffer: 16 * 1024 * 1024,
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

// Required cases are the actual Vitest collection for this config, platform,
// and invocation. Capture before execution, never infer from pass/skip counts.
// A declared skip or todo is non-selected, not an executed case; Vitest does
// not expose skipIf's predicate, so absent notes remain explicitly unknown.
function verifyCaseCoverage(cases, files) {
  if (!Array.isArray(cases) || !cases.length) throw Error('Missing case coverage evidence');
  const ids = new Set(), coveredFiles = new Set(), skips = [];
  let passed = 0, todo = 0;
  for (const row of cases) {
    if (!row?.id || typeof row.name !== 'string' || !Array.isArray(row.titlePath) || !row.titlePath.length || row.titlePath.some(title => typeof title !== 'string') || !files.includes(row.file) ||
        ids.has(row.id)) throw Error('Missing, invalid or duplicated case identity');
    ids.add(row.id);
    coveredFiles.add(row.file);
    if (row.mode === 'run' && row.state === 'passed') passed++;
    else if ((row.mode === 'skip' || row.mode === 'todo') && row.state === 'skipped') {
      if (row.mode === 'todo') todo++;
      skips.push(`${row.file}: ${row.name} [${row.mode === 'todo' ? 'todo' : 'declared skip'}; reason: ${row.reason ?? 'not supplied by Vitest'}]`);
    } else throw Error(`Required or unexpected case not executed: ${row.file}: ${row.name} (${row.mode} → ${row.state}; ${row.reason ?? 'no reason supplied'})`);
  }
  if (files.some(file => !coveredFiles.has(file))) throw Error('Missing case evidence for a test file');
  return { passed, skipped: skips.length, todo, skips };
}

function testReport(data, evidence) {
  if (!data.success || data.numFailedTests !== 0 || data.numFailedTestSuites !== 0 || !Array.isArray(data.testResults) || !data.testResults.length) throw Error('Invalid or empty test report');
  if (!Array.isArray(evidence?.collected) || !Array.isArray(evidence?.completed)) throw Error('Missing native case evidence');
  const files = [], countsByFile = new Map(), assertionKeys = new Map();
  for (const file of data.testResults) {
    if (file.status !== 'passed' || !Array.isArray(file.assertionResults) || !file.assertionResults.length) throw Error('Incomplete test file report');
    const name = relativeTest(file.name);
    files.push(name);
    const counts = { passed: 0, skipped: 0, todo: 0 }, keys = [];
    for (const assertion of file.assertionResults) {
      if (assertion.status === 'passed' || assertion.status === 'skipped' || assertion.status === 'todo') counts[assertion.status]++;
      else throw Error(`Incomplete or failed test: ${assertion.fullName} (${assertion.status})`);
      if (!Array.isArray(assertion.ancestorTitles) || typeof assertion.title !== 'string') throw Error('Missing JSON case identity');
      keys.push(JSON.stringify([[...assertion.ancestorTitles, assertion.title], assertion.status]));
    }
    countsByFile.set(name, counts);
    assertionKeys.set(name, keys.sort());
  }
  const completed = new Map(evidence.completed.map(test => [test.id, test]));
  if (completed.size !== evidence.completed.length || completed.size !== evidence.collected.length) throw Error('Missing or duplicate native case results');
  const cases = evidence.collected.map(test => {
    const result = completed.get(test.id);
    if (!result || result.file !== test.file || result.name !== test.name || JSON.stringify(result.titlePath) !== JSON.stringify(test.titlePath)) throw Error(`Missing or mismatched required case: ${test.file}: ${test.name}`);
    return { ...test, state: result.state, reason: result.reason ?? null };
  });
  const validated = verifyCaseCoverage(cases, files);
  for (const file of files) {
    const fileCases = cases.filter(row => row.file === file);
    const observed = verifyCaseCoverage(fileCases, [file]);
    const keys = fileCases.map(row => JSON.stringify([row.titlePath, row.mode === 'todo' ? 'todo' : row.state])).sort();
    if (JSON.stringify(keys) !== JSON.stringify(assertionKeys.get(file))) throw Error(`Case identities/statuses disagree with JSON report: ${file}`);
    const expected = countsByFile.get(file);
    if (observed.passed !== expected.passed || observed.skipped !== expected.skipped + expected.todo || observed.todo !== expected.todo) {
      throw Error(`Case results do not agree with JSON report: ${file}`);
    }
  }
  if (data.numTotalTests !== validated.passed + validated.skipped || data.numPassedTests !== validated.passed ||
      data.numPendingTests + data.numTodoTests !== validated.skipped) throw Error('Test report totals do not agree with executed assertions');
  // Timing is supplemental, not a required case identity or coverage gate.
  const timingKeys = ['environmentSetupMs','prepareMs','collectMs','setupMs','testsMs'];
  const seenTimings = new Set(), fileTimings = [];
  for (const item of Array.isArray(evidence.fileTimings) ? evidence.fileTimings : []) {
    if (!files.includes(item?.file) || seenTimings.has(item.file) || timingKeys.some(key => !Number.isFinite(item[key]) || item[key] < 0)) continue;
    seenTimings.add(item.file);
    fileTimings.push(Object.fromEntries(['file',...timingKeys].map(key => [key,item[key]])));
  }
  return { files, cases, fileTimings, ...validated };
}

function failedTestDiagnostic(report) {
  try {
    const data = JSON.parse(readFileSync(report, 'utf8'));
    if (!Array.isArray(data.testResults)) return { report: 'invalid' };
    const failures = data.testResults.flatMap(file => {
      const name = relativeTest(file.name);
      const cases = (file.assertionResults ?? []).filter(test => !['passed', 'skipped', 'todo'].includes(test.status))
        .map(test => ({ file: name, name: test.fullName, status: test.status,
          message: test.failureMessages?.[0]?.slice(0, 500) ?? null }));
      if (file.status === 'failed' && !cases.length) cases.push({ file: name, name: null, status: 'failed', message: file.message?.slice(0, 500) ?? null });
      return cases;
    });
    return { report: 'available', files: data.testResults.length,
      passed: data.numPassedTests ?? null, skipped: data.numPendingTests ?? null,
      failed: data.numFailedTests ?? null, failures };
  } catch (error) { return { report: error.code === 'ENOENT' ? 'missing' : 'invalid' }; }
}

function rendererTypeHeapEnv(env, memoryBytes) {
  // Only the dedicated hosted renderer check uses this budget. Preserve a
  // caller's explicit heap setting and reuse the existing Windows key casing.
  const keys = Object.keys(env).filter(key => key.toUpperCase() === 'NODE_OPTIONS');
  if (keys.length > 1) return {};
  const key = keys[0] || 'NODE_OPTIONS';
  const options = env[key] || '';
  if (/--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:[=\s"']|$)/i.test(options)) return {};
  const heapMiB = Math.min(6144, Math.floor(memoryBytes / 1024 ** 2) - 2048);
  if (!Number.isFinite(heapMiB) || heapMiB <= 4096) return {};
  return { [key]: `${options ? options + ' ' : ''}--max-old-space-size=${heapMiB}` };
}

function runCheck(command, out, dedicatedRenderer) {
  if (command === 'renderer-types') pnpm(['exec', 'tsc', '--noEmit'], false,
    dedicatedRenderer ? rendererTypeHeapEnv(process.env, totalmem()) : {});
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
    const caseReport = path.join(out, `${suite}-${index}.cases.json`);
    try {
      pnpm(['exec', 'vitest', 'run', ...config, `--shard=${index}/${count}`, '--maxWorkers=2', '--reporter=default', '--reporter=json',
        '--reporter=./scripts/ci-case-reporter.mjs', `--outputFile.json=${report}`], false, { CI_CASE_RECEIPT: caseReport });
      const data = JSON.parse(readFileSync(report, 'utf8'));
      return { manifest, ...testReport(data, JSON.parse(readFileSync(caseReport, 'utf8'))) };
    } catch (error) {
      // Keep the primary exit/coverage error. A missing or corrupt report is
      // separate diagnostic information, never a second exception.
      error.diagnostic = failedTestDiagnostic(report);
      throw error;
    }
  }
  return {};
}

function execute(layout, id, out, candidate) {
  const task = matrixPlan(layout).find(t => t.id === id);
  if (!task || git('rev-parse', 'HEAD') !== candidate) throw Error('Matrix task or candidate does not match plan');
  mkdirSync(out, { recursive: true });
  const start = Date.now(), results = [], source = receiptSource(candidate);
  const dedicatedRenderer = String(layout) === '16' && id === 'renderer-types' &&
    process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true';
  for (const command of task.commands) {
    const begin = Date.now();
    try { results.push({ command, status: 'success', ...runCheck(command, out, dedicatedRenderer), elapsedMs: Date.now() - begin }); }
    catch (error) { console.error(error); results.push({ command, status: 'failure', error: error.message, diagnostic: error.diagnostic, elapsedMs: Date.now() - begin }); }
  }
  const receipt = { id, candidate, platform: process.platform, elapsedMs: Date.now() - start, results, source };
  writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(receipt));
  if (results.some(r => r.status !== 'success')) process.exitCode = 1;
}

function loadReceipts(dir) {
  const receipts = [], problems = [], unreadable = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (error) { return { receipts, problems: [`Receipt directory unavailable: ${error.code ?? 'unknown'}`], unreadable }; }
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    try { receipts.push({ ...JSON.parse(readFileSync(path.join(dir, entry.name, 'receipt.json'), 'utf8')), artifactName:entry.name }); }
    catch (error) { const problem = `Unreadable receipt ${entry.name}: ${error.code ?? 'invalid JSON'}`; problems.push(problem); unreadable.push({name:entry.name,problem}); }
  }
  return { receipts, problems, unreadable };
}

function readJobStatuses(file) {
  if (!file || !existsSync(file)) return [];
  try { return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  catch { return []; } // supplemental evidence only; receipt checks still decide
}

// All requests are read-only and time-bounded. A history outage is merely an
// unavailable shadow comparison, never an added gate or a reason to skip.
function actionsClient(repository, milliseconds = 6000, current = null) {
  const deadline = Date.now() + milliseconds;
  const invoke = (program,args,options={}) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('Shadow budget exhausted');
    return execFileSync(program,args,{ cwd:root, stdio:['ignore','pipe','pipe'], timeout:remaining, maxBuffer:1024*1024,...options });
  };
  const api = endpoint => `repos/${repository}/actions/${endpoint}`;
  const repoApi = (endpoint, maxBuffer = 1024*1024) => JSON.parse(invoke('gh',['api',`repos/${repository}/${endpoint}`],{encoding:'utf8',maxBuffer}));
  return {
    get:endpoint => JSON.parse(invoke('gh',['api',api(endpoint)],{encoding:'utf8'})),
    commit:id => repoApi(`git/commits/${id}`),
    isAncestor:(ancestor,descendant) => {
      const comparison = repoApi(`compare/${ancestor}...${descendant}?per_page=1`);
      return ['ahead','identical'].includes(comparison.status) && comparison.base_commit?.sha === ancestor &&
        comparison.merge_base_commit?.sha === ancestor;
    },
    tree:id => {
      if (id !== current?.tree) return repoApi(`git/trees/${id}?recursive=1`,4*1024*1024);
      // Core already checked out this exact synthetic candidate. Its local
      // Git object is authoritative; no duplicate network round-trip.
      const raw = invoke('git',['ls-tree','-r','-z','--full-tree',id],{encoding:'utf8',maxBuffer:4*1024*1024});
      const entries = raw.split('\0').filter(Boolean).map(record => {
        const match = /^(\d+) (\w+) ([a-f0-9]{40})\t([\s\S]+)$/.exec(record);
        if (!match) throw Error('Invalid current Git tree entry');
        return {mode:match[1],type:match[2],sha:match[3],path:match[4]};
      });
      return {sha:id,truncated:false,tree:entries};
    },
    list:(endpoint,property) => invoke('gh',['api','--paginate',api(endpoint),'--jq',`.${property}[]`],{encoding:'utf8'})
      .split(/\r?\n/).filter(Boolean).map(row => JSON.parse(row)),
    download:artifact => {
      if (!/^sha256:[a-f0-9]{64}$/.test(artifact.digest || '') || !Number.isSafeInteger(artifact.id) ||
          !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 || artifact.size_in_bytes > 128*1024) throw Error('Missing or oversized artifact identity');
      const zip = invoke('gh',['api',api(`artifacts/${artifact.id}/zip`)],{maxBuffer:128*1024});
      if ('sha256:'+createHash('sha256').update(zip).digest('hex') !== artifact.digest) throw Error('Artifact digest mismatch');
      const dir = mkdtempSync(path.join(tmpdir(),'panda-ci-shadow-'));
      try {
        const file = path.join(dir,'receipt.zip');
        writeFileSync(file,zip);
        // Never extract paths supplied by an old candidate into the workspace.
        return JSON.parse(invoke('unzip',['-p',file,'receipt.json'],{encoding:'utf8',maxBuffer:256*1024}));
      } finally { rmSync(dir,{recursive:true,force:true}); }
    },
  };
}

function belongsToPr(run, context, workflowId) {
  return Boolean(run && Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_number) &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 && run.workflow_id === workflowId &&
    run.event === 'pull_request' && String(run.repository?.id) === context.repositoryId &&
    String(run.head_repository?.id) === context.repositoryId &&
    typeof run.path === 'string' && context.workflowRef?.split('@')[0] === context.repository + '/' + run.path.split('@')[0] &&
    Array.isArray(run.pull_requests) && run.pull_requests.some(pr => pr.number === context.prNumber));
}

function artifactMatchesRun(artifact,run,context) {
  const identity = artifact?.workflow_run;
  return artifact?.expired === false && Number.isSafeInteger(artifact.id) &&
    /^sha256:[a-f0-9]{64}$/.test(artifact.digest || '') &&
    identity?.id === run.id && String(identity.repository_id) === context.repositoryId &&
    String(identity.head_repository_id) === context.repositoryId && identity.head_sha === run.head_sha;
}

// Only the most recent source within a bounded same-workflow sample is
// considered. Missing, newer negative or moved-head evidence cannot fall
// through to an arbitrarily old green run. Do not trust API data supplied by
// a receipt itself: this collector obtains it independently from GitHub.
function collectHistory(layout,context,runId,attempt,client) {
  const history = [];
  if (!context.prNumber || !context.repositoryId || !context.repository || !context.head ||
      !context.base || !context.workflowRef || !/^[\w.-]+\/[\w.-]+$/.test(context.repository) ||
      !/^\d+$/.test(runId) || !Number.isInteger(attempt) || attempt < 1) {
    return {history,unavailable:'No supported same-repository PR identity'};
  }
  try {
    const active = client.get(`runs/${runId}`);
    if (String(active.id) !== runId || active.run_attempt !== attempt || !Number.isSafeInteger(active.workflow_id) ||
        !belongsToPr(active,context,active.workflow_id) || active.head_sha !== context.head) {
      return {history,unavailable:'Current run does not have independently confirmed PR metadata'};
    }
    // A same-run native retry is the closest historical source. Otherwise
    // inspect a bounded recent sample; no repeated full-run or forced rerun.
    const recent = attempt > 1 ? [active] :
      client.get(`workflows/${active.workflow_id}/runs?event=pull_request&per_page=10`).workflow_runs;
    if (!Array.isArray(recent)) return {history,unavailable:'History listing unavailable'};
    const previous = recent.filter(r => belongsToPr(r,context,active.workflow_id) &&
      (attempt > 1 ? r.id === active.id : r.run_number < active.run_number))
      .sort((a,b) => b.run_number - a.run_number)[0];
    if (!previous) return {history,unavailable:'No matching earlier PR run in the bounded sample'};
    const sourceRun = {id:String(previous.id),workflowId:String(previous.workflow_id),runNumber:previous.run_number,head:previous.head_sha};
    const tasks = matrixPlan(layout).filter(task => task.commands.some(staticCommand));
    // Compute cross-candidate evidence once per distinct source identity,
    // not a fresh tree scan/download for each static command.
    const comparisons = new Map();
    const sourceAttempt = attempt > 1 ? attempt - 1 : previous.run_attempt;
    // The prior run may be cancelled, yet a completed independent job can
    // still have an intact artifact. Enumerate each attempt, newest owns.
    const allJobs = [];
    for(let n=sourceAttempt;n>=1;n--) {
      const jobs = client.list(`runs/${previous.id}/attempts/${n}/jobs?per_page=100`,'jobs');
      allJobs.push(...jobs.map(job => ({...job,attempt:n})));
      if (tasks.every(task => allJobs.some(job => job.name === `CI / ${task.id}`))) break;
    }
    const artifacts = client.list(`runs/${previous.id}/artifacts?per_page=100`,'artifacts');
    for (const task of tasks) {
      const jobMatches = allJobs.filter(j => j.name === `CI / ${task.id}`);
      const latest = Math.max(0,...jobMatches.map(j => j.attempt));
      const owners = jobMatches.filter(j => j.attempt === latest);
      const row = {taskId:task.id,run:sourceRun,job:owners.length === 1 ? owners[0] : null,sourceVerified:false};
      history.push(row);
      // A named artifact from a newer historical attempt contradicts the
      // job listing even if its content or digest is unavailable. Exclude
      // the currently executing attempt when comparing native retries.
      const prefix = `flash-ci-${task.id}-a`;
      if (artifacts.some(artifact => {
        if (typeof artifact?.name !== 'string' || !artifact.name.startsWith(prefix)) return false;
        const suffix = artifact.name.slice(prefix.length);
        return /^[1-9]\d*$/.test(suffix) && Number(suffix) > latest && Number(suffix) <= sourceAttempt;
      })) { row.reason = 'Newer historical artifact contradicts prior job attempt listing'; continue; }
      if (!row.job || !Number.isSafeInteger(row.job.id) || !Number.isSafeInteger(row.job.run_id) || row.job.run_id !== previous.id) {
        row.reason = 'Independent job identity unavailable or ambiguous'; continue;
      }
      if (row.job.conclusion !== 'success' || row.job.status !== 'completed') { row.reason = 'Prior independent job did not complete successfully'; continue; }
      const matches = artifacts.filter(a => a.name === `flash-ci-${task.id}-a${latest}`);
      if (matches.length !== 1 || !artifactMatchesRun(matches[0],previous,context)) {
        row.reason = 'Missing, expired, ambiguous or unbound prior artifact'; continue;
      }
      row.artifact = matches[0];
      try {
        row.receipt = client.download(row.artifact);
        const source = row.receipt?.source;
        if (source?.head !== previous.head_sha) {
          row.reason = 'Prior artifact source head does not match independently identified run'; continue;
        }
        row.sourceVerified = true;
        if (!exactFields(source,context,comparisonKeys)) {
          const key = JSON.stringify([...crossContextKeys,...candidateKeys].map(field=>source[field]));
          if (!comparisons.has(key)) comparisons.set(key,crossCandidateEvidence(source,context,client));
          row.crossCandidate = comparisons.get(key);
        }
      } catch { row.reason = 'Prior artifact could not be downloaded and digest-verified within the shadow budget'; }
    }
    return {history,unavailable:null};
  } catch { return {history,unavailable:'Authenticated history unavailable or bounded comparison time exhausted'}; }
}

function shadow(layout,candidate) {
  let result;
  try {
    const context = candidateContext(candidate), loaded = loadReceipts(process.env.CI_RECEIPTS);
    const id = process.env.GITHUB_RUN_ID || '', attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
    const selected = resolveAttemptReceipts(layout,loaded.receipts,readJobStatuses(process.env.CI_JOB_STATUS),id,attempt);
    const {history,unavailable} = collectHistory(layout,context,id,attempt,actionsClient(context.repository,6000,context));
    result = predictReuse(layout,context,selected.receipts,history,unavailable);
  } catch {
    result = {mode:'shadow-only',execute:matrixPlan(layout),authorizedReuse:[],unavailable:'Current candidate or authenticated history unavailable'};
  }
  const message = '## Flash CI II: shadow comparison (all tasks still executed)\n\n' + JSON.stringify(result,null,2) + '\n';
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,message);
}

function main() {
  const action = process.argv[2], layout = process.env.CI_LAYOUT || '16', candidate = process.env.CI_CANDIDATE || git('rev-parse', 'HEAD');
  if (action === 'plan') {
    const matrix = { include: matrixPlan(layout).map(({ id }) => ({ id })) };
    const output = `matrix=${JSON.stringify(matrix)}\nlayout=${layout}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
    console.log(output);
  } else if (action === 'run') execute(layout, process.env.CI_TASK, process.env.CI_RECEIPTS, candidate);
  else if (action === 'shadow') shadow(layout,candidate);
  else if (action === 'verify') {
    const loaded = loadReceipts(process.env.CI_RECEIPTS);
    const jobStatuses = readJobStatuses(process.env.CI_JOB_STATUS);
    const current = process.env.GITHUB_RUN_ID && process.env.GITHUB_RUN_ATTEMPT
      ? resolveAttemptReceipts(layout, loaded.receipts, jobStatuses, process.env.GITHUB_RUN_ID, Number(process.env.GITHUB_RUN_ATTEMPT), loaded.unreadable)
      : { receipts:loaded.receipts, problems:[], statuses:jobStatuses };
    const readProblems = current.priorAttempts ? loaded.problems.filter(problem => !loaded.unreadable.some(item => item.problem === problem)) : loaded.problems;
    const summary = summarizeReceipts(layout, candidate, current.receipts, [...readProblems,...current.problems], current.statuses);
    if (current.priorAttempts?.length) summary.priorAttempts = current.priorAttempts;
    const message = `## Core CI: ${summary.complete ? 'complete coverage' : 'incomplete coverage'}\nCandidate: ${candidate}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`;
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message);
    if (!summary.complete) process.exitCode = 1;
  } else throw Error(`Unknown matrix command: ${action}`);
}

if (require.main === module) main();
module.exports = { matrixPlan, verifyReceipts, summarizeReceipts, loadReceipts, failedTestDiagnostic, testReport, verifyCaseCoverage, rendererTypeHeapEnv, resolveAttemptReceipts, predictReuse, collectHistory };
