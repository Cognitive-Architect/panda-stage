// Supplemental performance measurements only. They never satisfy verification,
// select executed tests, or change the layout; the native matrix owns coverage.
const phases = {
  checkoutSeconds: /^Run actions\/checkout@/,
  packageManagerSetupSeconds: /^Run pnpm\/action-setup@/,
  nodeSetupIncludingCacheSeconds: /^Run actions\/setup-node@/,
  cacheRestoreSeconds: /^Restore dependency cache$/,
  frozenInstallSeconds: /^Install dependencies$/,
  executionSeconds: /^(Execute assigned checks|(?:Typecheck|Lint|Unit tests|Integration tests|Build) \(serial compatibility\))$/,
  uploadSeconds: /^Publish compact coverage receipt$/,
};
const time = value => {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : null;
};
const span = (start, end) => start !== null && end !== null && end >= start ? (end-start)/1000 : null;

function summarizePhases(jobs, completeSnapshot = false) {
  const business = jobs.filter(job => job.name?.startsWith('CI / '));
  const result = business.map(job => {
    const start = time(job.started_at), end = time(job.completed_at);
    const seconds = job.status === 'completed' && job.conclusion !== 'skipped' ? span(start, end) : null;
    const intervals = [];
    const values = {};
    for (const [label, pattern] of Object.entries(phases)) {
      const steps = (job.steps ?? []).filter(step => pattern.test(step.name) && step.conclusion !== 'skipped');
      // A duplicate step identity or missing timestamp is not a zero duration.
      const names = steps.map(step => step.name);
      const measured = steps.map(step => ({start: time(step.started_at), end: time(step.completed_at)}));
      const valid = seconds !== null && steps.length && new Set(names).size === names.length &&
        (label === 'executionSeconds' || steps.length === 1) &&
        measured.every(interval => span(interval.start, interval.end) !== null && interval.start >= start && interval.end <= end);
      values[label] = valid ? measured.reduce((sum, interval) => sum + span(interval.start, interval.end), 0) : null;
      if (valid) intervals.push(...measured);
    }
    // setup-node's bundled cache restore cannot be separately measured with
    // the ordinary jobs API. Don't manufacture a split or double-count it.
    const required = ['checkoutSeconds', 'packageManagerSetupSeconds', 'nodeSetupIncludingCacheSeconds', 'frozenInstallSeconds', 'executionSeconds'];
    if (job.name !== 'CI / serial') required.push('uploadSeconds');
    const sorted = intervals.sort((a,b) => a.start-b.start);
    const nonOverlapping = sorted.every((row, i) => i === 0 || row.start >= sorted[i-1].end);
    const classified = sorted.reduce((sum, row) => sum + span(row.start,row.end),0);
    const remainder = seconds !== null && required.every(key => values[key] !== null) && nonOverlapping ? seconds-classified : null;
    return { name: job.name, seconds, completedAt:seconds === null ? null : job.completed_at, ...values, unclassifiedSeconds: remainder };
  });
  // Only identify the last business completion when all are settled. A
  // partial attempt cannot establish that a currently reported job is last.
  const ready = completeSnapshot && business.length && business.every(job => job.status === 'completed' && job.conclusion !== 'skipped' &&
    span(time(job.started_at), time(job.completed_at)) !== null);
  const last = ready ? [...business].sort((a,b) => time(b.completed_at)-time(a.completed_at))[0] : null;
  const oneJob = name => {
    const matches = jobs.filter(job => job.name === name && job.status === 'completed' && job.conclusion !== 'skipped');
    return matches.length === 1 ? matches[0] : null;
  };
  const oneStep = (job, pattern) => {
    if (!job) return null;
    const matches = (job.steps ?? []).filter(step => pattern.test(step.name) && step.conclusion !== 'skipped');
    if (matches.length !== 1) return null;
    const from = time(matches[0].started_at), to = time(matches[0].completed_at), start = time(job.started_at), end = time(job.completed_at);
    return start !== null && end !== null && from !== null && to !== null && from >= start && to <= end ? span(from,to) : null;
  };
  const route = oneJob('CI scope and plan'), core = oneJob('Core CI'), final = oneJob('Final CI result');
  const firstBusiness = ready ? Math.min(...business.map(job=>time(job.started_at))) : null;
  const aggregation = {
    receiptDownloadSeconds: oneStep(core,/^Run actions\/download-artifact@/),
    coverageVerificationSeconds: oneStep(core,/^Verify complete matrix coverage$/),
    coreStatusSeconds: oneStep(core,/^Check route and matrix status$/),
    finalReportSeconds: oneStep(final,/^Report result$/),
    afterRouteBeforeBusinessSeconds: span(time(route?.completed_at),firstBusiness),
    afterBusinessBeforeCoreSeconds: span(time(last?.completed_at),time(core?.started_at)),
    afterCoreBeforeFinalSeconds: completeSnapshot ? span(time(core?.completed_at),time(final?.started_at)) : null,
  };
  return { jobs: result.map(row=>({...row,secondsBeforeLastBusinessCompletion:span(time(row.completedAt),time(last?.completed_at))})),
    aggregation, lastBusinessCompletion: last ? { name: last.name, completedAt: last.completed_at } : null };
}

const validFile = file => typeof file === 'string' && /^tests\/(?:unit|contract|integration)\/.+\.test\.ts$/.test(file) &&
  !file.split('/').includes('..') && !/[\\\0\r\n]/.test(file);
const stable = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const durationFields = ['environmentSetupMs', 'prepareMs', 'collectMs', 'setupMs', 'testsMs'];
const unavailable = reason => ({kind: 'unavailable', reason});

function compareShardBalance(manifest, nativeShards, history, target) {
  if (!Array.isArray(manifest) || !manifest.length || !manifest.every(validFile) || new Set(manifest).size !== manifest.length ||
      !Array.isArray(nativeShards) || ![1,2,4,8].includes(nativeShards.length) ||
      !nativeShards.every(group => Array.isArray(group) && group.length && group.every(validFile))) return unavailable('Invalid manifest or native assignments');
  const observed = nativeShards.flat(), sortedManifest = [...manifest].sort();
  if (observed.length !== manifest.length || new Set(observed).size !== observed.length ||
    [...observed].sort().some((file,index) => file !== sortedManifest[index])) return unavailable('Native assignments do not cover exact manifest');
  if (!history || !target || !['win32','linux','darwin'].includes(target.platform) || !target.arch ||
      !['unit','integration'].includes(target.suite) || history.platform !== target.platform ||
      history.arch !== target.arch || history.suite !== target.suite || history.costKind !== 'module-diagnostic' ||
      !history.candidate || !Array.isArray(history.files) ||
      !(history.origin === 'local' ? typeof history.sampleId === 'string' && history.sampleId.length > 0 :
        Number.isSafeInteger(history.runId) && history.runId >= 1 && Number.isSafeInteger(history.attempt) && history.attempt >= 1)) return unavailable('Comparable module timing evidence unavailable');
  const suiteMatches = file => target.suite === 'unit' ? /^tests\/(?:unit|contract)\//.test(file) : /^tests\/integration\//.test(file);
  if (!manifest.every(suiteMatches)) return unavailable('Wrong suite manifest');
  const known = new Map();
  for (const row of history.files) {
    if (!validFile(row?.file) || !suiteMatches(row.file) || known.has(row.file) || !durationFields.every(field => Number.isFinite(row[field]) && row[field] >= 0)) {
      return unavailable('Invalid or duplicate historical timing');
    }
    const sum = durationFields.reduce((total,field) => total + row[field], 0);
    if (!Number.isFinite(sum)) return unavailable('Invalid historical timing weight');
    known.set(row.file, sum);
  }
  // A new file, unexecuted module (all-zero diagnostic), or file absent from
  // history still belongs to the current manifest. Estimate a weight and
  // disclose it; this is not actual wall time or permission to skip execution.
  const sample = manifest.map(file => known.get(file)).filter(value => value > 0).sort((a,b)=>a-b);
  if (!sample.length) return unavailable('No comparable positive module timings');
  const mid = Math.floor(sample.length/2);
  const median = sample.length % 2 ? sample[mid] : sample[mid-1]/2 + sample[mid]/2;
  const estimatedFiles = manifest.filter(file => !(known.get(file)>0)).sort(stable);
  const weight = file => known.get(file)>0 ? known.get(file) : median;
  if (!Number.isFinite(manifest.reduce((total,file)=>total+weight(file),0))) return unavailable('Invalid aggregate timing weight');
  const balanced = nativeShards.map(() => ({ files: [], weightMs: 0 }));
  const sortedFiles = [...manifest].sort((a,b) => weight(b)-weight(a) || stable(a,b));
  for (const file of sortedFiles) {
    // Prefer empty groups first, then the lowest estimated load, stable by id.
    const selected = balanced.find(group=>!group.files.length) ?? balanced.reduce((a,b)=>a.weightMs<=b.weightMs?a:b);
    selected.files.push(file);
    selected.weightMs += weight(file);
  }
  const native = nativeShards.map(files => ({ files: [...files], weightMs: files.reduce((sum,file)=>sum+weight(file),0) }));
  const identity = history.origin === 'local' ? {origin:'local',sampleId:history.sampleId} : {origin:'actions',runId:history.runId,attempt:history.attempt};
  return {kind:'offline-estimate-only', source: {candidate: history.candidate, ...identity, platform: history.platform, arch: history.arch, suite: history.suite},
    estimatedFiles, native, balanced, nativePeakWeightMs: Math.max(...native.map(group=>group.weightMs)),
    balancedPeakWeightMs: Math.max(...balanced.map(group=>group.weightMs))};
}


// Use only a settled, complete, native current run. Rerun receipts from
// several attempts remain valid coverage elsewhere but do not form one
// comparable same-input throughput sample.
function summarizeShardBalance(complete, candidate, receipts) {
  return Object.fromEntries(['unit','integration'].map(suite => {
    if (!complete) return [suite,unavailable('Current native matrix coverage is incomplete')];
    const rows = receipts.flatMap(receipt => (receipt.results ?? []).filter(result =>
      new RegExp('^'+suite+':').test(result.command)).map(result => ({receipt,result})));
    const first = rows[0]?.receipt.source;
    const runtimeKeys = ['platform','arch','node','pnpm','imageOS','imageVersion','clean','nodeOptions'];
    if (!rows.length || !first || first.runtime?.clean !== true || rows.some(({receipt,result}) => {
      const source = receipt.source;
      return receipt.candidate !== candidate || result.status !== 'success' ||
        source?.candidate !== candidate || source.runId !== first.runId || source.attempt !== first.attempt ||
        !runtimeKeys.every(key => first.runtime[key] !== undefined && first.runtime[key] !== null && first.runtime[key] === source.runtime?.[key]);
    })) return [suite,unavailable('Same-candidate, same-attempt module timing evidence unavailable')];
    const manifest = rows.find(({result}) => result.command.startsWith(suite+':1/'))?.result.manifest;
    const target = {platform:first.runtime.platform,arch:first.runtime.arch,suite};
    const history = {candidate,runId:Number(first.runId),attempt:first.attempt,...target,costKind:'module-diagnostic',
      files:rows.flatMap(({result})=>result.fileTimings ?? [])};
    const comparison = compareShardBalance(manifest, rows.map(({result})=>result.files), history, target);
    if (comparison.kind !== 'offline-estimate-only') return [suite,comparison];
    // No huge manifest duplication in a routine Core receipt.
    const compact = groups => groups.map(({files,weightMs}) => ({fileCount:files.length,weightMs}));
    return [suite,{kind:comparison.kind,source:comparison.source,estimatedFileCount:comparison.estimatedFiles.length,
      native:compact(comparison.native),balanced:compact(comparison.balanced),nativePeakWeightMs:comparison.nativePeakWeightMs,
      balancedPeakWeightMs:comparison.balancedPeakWeightMs}];
  }));
}

module.exports = { summarizePhases, compareShardBalance, summarizeShardBalance };
