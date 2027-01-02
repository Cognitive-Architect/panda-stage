import { SeriesAudioDeliveryPanel } from './SeriesAudioDeliveryPanel';
import { queueProblem, queueStateLabels } from './exportTaskState';
import { useRef, useState, type ReactNode } from 'react';
import { DELIVERY_REVIEW_RANGE_PAGE, type DeliveryReviewRangeCoverage } from '../../shared/delivery-provenance';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../shared/export-output-profile';
import type { QueueReceipt } from '../../shared/export-queue';
import type { SeriesDeliveryAction } from '../../shared/series-delivery-api';

import type { SavedSeriesScene } from '../../shared/series-saved-scene';
import type { SeriesArtifactInspection, SeriesDeliveryResultRow, SeriesDeliverySourceInfo } from '../../shared/series-delivery-response';

type TemporaryTake = NonNullable<Extract<SeriesDeliveryAction, { kind: 'preview' }>['batch']['sources'][number]['temporaryTake']>;
type Target = { root: SeriesDeliverySourceInfo; sequenceId: string; landscapeId: string; portraitId: string;
  portraitProfile?: string; landscapeProfile?: string; selectedRange?: boolean; temporaryTake?: TemporaryTake };
function makeTarget(root: SeriesDeliverySourceInfo, sequenceId: string): Target {
  const sequence = root.sequences.find(row => row.id === sequenceId);
  return { root, sequenceId, landscapeId: crypto.randomUUID(), portraitId: crypto.randomUUID(),
    landscapeProfile: sequence?.presentations?.find(row => row.width > row.height)?.id,
    portraitProfile: sequence?.presentations?.find(row => row.height > row.width)?.id };
}
const starter = (paths: string[]) => paths.join('\n');
const retargetable = (row: SeriesDeliveryResultRow, batchId: string): QueueReceipt | undefined => {
  const receipt = 'state' in row ? row : 'queue' in row && row.queue && 'state' in row.queue ? row.queue : undefined;
  return receipt?.series?.batchId === batchId && ['attention', 'failed', 'paused'].includes(receipt.state) ? receipt : undefined;
};

function checkedAuditions(batch: Extract<SeriesDeliveryAction, { kind: 'preview' }>['batch'], rows: SeriesDeliveryResultRow[]) {
  return batch.sources.every(source => !source.temporaryTake || source.presets.every(preset => rows.some(row => {
    if (!('conflict' in row) || row.conflict || row.error || row.projectId !== source.projectId) return false;
    const tag = row.series, sample = tag.temporaryTake, requested = source.temporaryTake!;
    return tag.batchId === batch.batchId && tag.projectRoot === source.projectRoot &&
      tag.sourceSignature === source.expectedSourceSignature && tag.sourceUpdatedAt === source.expectedUpdatedAt &&
      tag.sequenceId === source.sequenceId && Boolean(tag.selectedRange) === Boolean(source.selectedRange) &&
      tag.presetId === preset.id && tag.profileId === preset.profileId && tag.approval?.kind === 'rough-cut' && tag.output.audio &&
      sample?.occurrenceId === requested.occurrenceId && sample.takeId === requested.takeId && sample.reason === requested.reason;
  })));
}

export function SeriesDeliveryPanel({ roots = [], renderTrace, onOpenScene }: {
  roots?: string[]; onOpenScene?: (scene: SavedSeriesScene) => void; renderTrace?: (inspection: SeriesArtifactInspection, coverage?: DeliveryReviewRangeCoverage) => ReactNode;
}) {
  const [paths, setPaths] = useState(starter(roots));
  const [targets, setTargets] = useState<Target[]>([]);
  const [directory, setDirectory] = useState('');
  const [pattern, setPattern] = useState('{order}-{episode}-{sequence}-{preset}');
  const [batchId, setBatchId] = useState<string>(() => crypto.randomUUID());
  const submittedBatch = useRef<string | undefined>(undefined);
  const [isolatedAudition, setIsolatedAudition] = useState(false);
  const [fps, setFps] = useState<24 | 25 | 30 | 50 | 60>(24);
  const [format, setFormat] = useState<'mp4' | 'webm'>('mp4');
  const [startPaused, setPaused] = useState(false);
  const [results, setResults] = useState<SeriesDeliveryResultRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [previewed, setPreviewed] = useState(false);
  const [landscape, setLandscape] = useState(true);
  const [portrait, setPortrait] = useState(true);
  const [masters, setMasters] = useState<ReadonlySet<string>>(() => new Set());
  const [inspections, setInspections] = useState<Record<string, SeriesArtifactInspection>>({});
  const [page, setPage] = useState({ offset: 0, total: 0 });
  const [retargetJob, setRetargetJob] = useState('');
  const [redelivery, setRedelivery] = useState<{ jobId: string; newJobId: string; outputPath: string }>();
  const [nextPath, setNextPath] = useState('');
  const [retryMode, setRetryMode] = useState<'frozen' | 'reprepare'>('frozen');
  const retargetSeries = results.map(row => retargetable(row, batchId)).find(row => row?.jobId === retargetJob)?.series;
  const retargetFrozenOnly = retargetSeries?.approval?.kind === 'master' || Boolean(retargetSeries?.temporaryTake || retargetSeries?.redeliveryOf);
  const [expectedSavedAt, setExpectedSavedAt] = useState('');
  const retargetAttempt = useRef<{ key: string; operationId: string } | null>(null);
  function clearRetarget() {
    setRetargetJob(''); setNextPath(''); setRetryMode('frozen'); setExpectedSavedAt('');
    retargetAttempt.current = null;
  }
  function replaceResults(rows: SeriesDeliveryResultRow[]) {
    clearRetarget(); setRedelivery(undefined); setResults(rows); setInspections({}); setPage({ offset: 0, total: 0 });
  }
  function changePaths(next: string) {
    setPaths(next); setTargets([]); replaceResults([]); setMasters(new Set()); setPreviewed(false); setIsolatedAudition(false);
  }
  async function run(action: SeriesDeliveryAction) {
    const response = await window.pandaStage.exportPreparation.seriesDelivery(action);
    if (!response.ok) throw new Error(response.message);
    return response.value;
  }
  async function operate(action: () => Promise<void>) {
    setBusy(true); setIssue('');
    try { await action(); }
    catch (failure) { setIssue(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }
  function presetFor(target: Target, orientation: 'landscape' | 'portrait') {
    const horizontal = orientation === 'landscape';
    return { id: horizontal ? target.landscapeId : target.portraitId,
      label: horizontal ? '横版' : '竖版', format, profileId: horizontal ? target.landscapeProfile : target.portraitProfile,
      output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: horizontal ? 1920 : 1080,
        height: horizontal ? 1080 : 1920, fit: horizontal ? 'fit' as const : 'crop' as const, fps } };
  }
  function approvalKey(target: Target, preset: ReturnType<typeof presetFor>) {
    return !target.temporaryTake && target.root.sourceSignature ? JSON.stringify([target.root.root, target.root.projectId, target.root.sourceSignature,
      target.root.updatedAt, target.sequenceId, target.selectedRange ?? false, preset]) : undefined;
  }
  function approvedPreset(target: Target, orientation: 'landscape' | 'portrait') {
    const preset = presetFor(target, orientation);
    const key = approvalKey(target, preset);
    const approval = key && masters.has(key)
      ? { kind: 'master' as const, approved: true as const } : { kind: 'rough-cut' as const };
    return { ...preset, approval };
  }
  function targetFor<K extends 'preview' | 'submit'>(kind: K) {
    return { kind, batch: { batchId, directory, pattern, startPaused, sources: targets.map(target => ({
      projectRoot: target.root.root, projectId: target.root.projectId, expectedUpdatedAt: target.root.updatedAt,
      expectedSourceSignature: target.root.sourceSignature,
      sequenceId: target.sequenceId || undefined, selectedRange: target.selectedRange || undefined,
      ...(target.temporaryTake ? { temporaryTake: { ...target.temporaryTake, reason: target.temporaryTake.reason.trim() } } : {}),
      presets: [
        ...(landscape ? [approvedPreset(target, 'landscape')] : []),
        ...(portrait ? [approvedPreset(target, 'portrait')] : []),
      ],
    })) } };
  }
  async function refreshBatch(offset = 0) {
    const value = await run(offset ? { kind: 'status', batchId, offset } : { kind: 'status', batchId });
    if (!('items' in value)) throw new Error('没有收到队列状态。');
    const refreshed = value.items.find(row => row.jobId === retargetJob);
    const attempt = retargetAttempt.current;
    const log = attempt && refreshed?.retargets?.find(item => item.operationId === attempt.operationId);
    if (!refreshed || !retargetable(refreshed, batchId) || log?.state === 'applied') clearRetarget();
    else if (log?.state === 'failed') retargetAttempt.current = null;
    setResults(value.items); setPage({ offset: value.offset, total: value.total }); setInspections({});
  }
  return <details>
    <summary>跨工程批量交付横版和竖版</summary>
    <fieldset disabled={busy}>
      <label>已保存工程路径，每行一个<textarea value={paths} rows={3} onChange={event => { changePaths(event.target.value); }} /></label>
      {roots.length > 0 && <button type="button" onClick={() => { changePaths(starter(roots)); }}>载入本批分集</button>}
      <button type="button" disabled={!paths.trim()} onClick={() => void operate(async () => {
        const loaded: Target[] = [];
        for (const root of [...new Set(paths.split('\n').map(line => line.trim()).filter(Boolean))].slice(0, 30)) {
          const model = await run({ kind: 'list-source', root });
          if (!('sequences' in model)) throw new Error('没有收到工程与剪法清单。');
          if (!loaded.some(target => target.root.root === model.root))
            loaded.push(makeTarget(model, model.sequences[0]?.id ?? ''));
        }
        setTargets(loaded); replaceResults([]); setMasters(new Set()); setPreviewed(false); setIsolatedAudition(false);
      })}>读取已保存工程与序列</button>
      {targets.map((target, index) => {
        const used = new Set(targets.filter(item => item !== target && item.root.root === target.root.root).map(item => item.sequenceId));
        const options = target.root.sequences.filter(row => !used.has(row.id));
        const selected = options.find(row => row.id === target.sequenceId);
        const profileOptions = selected?.presentations ?? [];
        const auditionOptions = target.root.sourceSignature ? selected?.temporaryTakes ?? [] : [];
        const alternative = options.find(row => row.id !== target.sequenceId);
        const canAdd = !!alternative || !!target.sequenceId && !used.has('');
        const patch = (change: Partial<Target>) => { setTargets(targets.map((row, i) => i === index ? { ...row, ...change } : row)); setPreviewed(false); };
        const auditionChanged = (change: Partial<Target>) => {
          replaceResults([]);
          if (submittedBatch.current === batchId) {
            // The prior batch is immutable. Reconsidering this occurrence
            // starts only another sample; do not reissue unrelated deliveries.
            setBatchId(crypto.randomUUID());
            setTargets([{ ...target, ...change }]);
            setIsolatedAudition(true);
            setPreviewed(false);
          } else patch(change);
        };
        const auditionKey = (row: Pick<TemporaryTake, 'occurrenceId' | 'takeId'>) => row.occurrenceId + ':' + row.takeId;
        return <fieldset key={target.landscapeId}><legend>{target.root.name}
          {targets.some(row => row.root.root !== target.root.root && row.root.name === target.root.name) &&
            ` · ${target.root.root.split(/[\\/]/u).filter(Boolean).at(-1)}`}</legend>
          <label>交付剪法<select value={target.sequenceId} onChange={event => {
            const change = { sequenceId: event.target.value, portraitProfile: undefined, landscapeProfile: undefined,
              selectedRange: false, temporaryTake: undefined };
            if (target.temporaryTake) auditionChanged(change); else patch(change);
          }}>{!used.has('') && <option value="">原镜头顺序</option>}
            {options.map(seq => <option key={seq.id} value={seq.id}>{seq.name}</option>)}
          </select></label>
          {selected?.selectedRange && <label><input type="checkbox" checked={target.selectedRange ?? false}
            onChange={event => patch({ selectedRange: event.target.checked })} />只交付保存的选区（{selected.selectedRange.startMs / 1000}–{selected.selectedRange.endMs / 1000} 秒）</label>}
          {auditionOptions.length > 0 && <label>未决出镜试映<select
            value={target.temporaryTake ? auditionKey(target.temporaryTake) : ''} onChange={event => {
              const option = auditionOptions.find(item => auditionKey(item) === event.target.value);
              auditionChanged({ temporaryTake: option ? { occurrenceId: option.occurrenceId, takeId: option.takeId, reason: '' } : undefined });
            }}>
            <option value="">沿用保存剪法</option>
            {auditionOptions.map(item => <option key={auditionKey(item)} value={auditionKey(item)}>
              出镜 {item.occurrenceNumber} · {item.shotName} · {item.takeName}
            </option>)}
          </select></label>}
          {!!selected?.omittedTemporaryTakes && <small>另有 {selected.omittedTemporaryTakes} 个候选未在此面板列出。</small>}
          {target.temporaryTake && <label>仍待定的原因<input maxLength={180} value={target.temporaryTake.reason} onChange={event =>
            auditionChanged({ temporaryTake: { ...target.temporaryTake!, reason: event.target.value } })} required /></label>}
          {canAdd && <button type="button" disabled={targets.length >= 30} onClick={() => {
            setTargets([...targets, makeTarget(target.root, alternative?.id ?? '')]); setPreviewed(false); setIsolatedAudition(false);
          }}>再交付本工程另一剪法</button>}
          {used.size > 0 && <button type="button" onClick={() => {
            setTargets(targets.filter(row => row !== target)); setPreviewed(false);
          }}>移除这份剪法</button>}
          {([['landscapeProfile', '横版规格'], ['portraitProfile', '竖版规格']] as const).map(([key, label]) =>
            <label key={key}>{label}<select value={target[key] ?? ''} onChange={event => patch({ [key]: event.target.value || undefined })}>
              <option value="">默认画幅和取景</option>
              {profileOptions.map(opt => <option key={opt.id} value={opt.id}>{opt.name} · {opt.width}×{opt.height}</option>)}
            </select></label>)}
          {target.temporaryTake && <span>仅交付带声音的未决试映，不改变剪法或母版。</span>}
          {!target.temporaryTake && (['landscape', 'portrait'] as const).filter(orientation => orientation === 'landscape' ? landscape : portrait)
            .map(orientation => {
              const preset = presetFor(target, orientation);
              const key = approvalKey(target, preset);
              return <label key={preset.id}><input type="checkbox" disabled={!key} checked={!!key && masters.has(key)}
                onChange={event => {
                  if (!key) return;
                  const checked = event.target.checked;
                  setMasters(previous => {
                    const next = new Set(previous);
                    if (checked) next.add(key); else next.delete(key);
                    return next;
                  });
                  setPreviewed(false);
                }} />确认{preset.label}为本机母版（未确认是粗剪）</label>;
            })}
        </fieldset>;
      })}
      {isolatedAudition && <small>新批次仅包含本次修改的剪法，不重交上一批其他产物。</small>}
      <label>输出目录<input value={directory} onChange={event => { setDirectory(event.target.value); setPreviewed(false); }} /></label>
      <label>文件名规则<input value={pattern} onChange={event => { setPattern(event.target.value); setPreviewed(false); }} /></label>
      <label>编码格式<select value={format} onChange={event => { setFormat(event.target.value === 'webm' ? 'webm' : 'mp4'); setPreviewed(false); }}>
        <option value="mp4">MP4</option><option value="webm">WebM</option></select></label>
      <label>帧率<select value={fps} onChange={event => { setFps(Number(event.target.value) as typeof fps); setPreviewed(false); }}>
        {[24, 25, 30, 50, 60].map(option => <option key={option} value={option}>{option}</option>)}</select></label>
      <label><input type="checkbox" checked={startPaused} onChange={event => { setPaused(event.target.checked); setPreviewed(false); }} />入队后先暂停</label>
      <label><input type="checkbox" checked={landscape} onChange={event => { setLandscape(event.target.checked); setPreviewed(false); }} />输出横版</label>
      <label><input type="checkbox" checked={portrait} onChange={event => { setPortrait(event.target.checked); setPreviewed(false); }} />输出竖版</label>
      <button type="button" disabled={!directory || !targets.length || !landscape && !portrait || targets.some(target => target.temporaryTake && !target.temporaryTake.reason.trim())} onClick={() => void operate(async () => {
        const preview = targetFor('preview');
        const value = await run(preview);
        if (!('batchId' in value) || !('results' in value) || value.batchId !== preview.batch.batchId)
          throw new Error('没有收到本批交付预览。');
        replaceResults(value.results);
        setPreviewed(checkedAuditions(preview.batch, value.results));

      })}>预览输出路径和冲突</button>
      <button type="button" disabled={!previewed} onClick={() => void operate(async () => {
        submittedBatch.current = batchId;
        const value = await run(targetFor('submit'));
        if (!('batchId' in value) || !('results' in value)) throw new Error('没有收到交付回执。');
        replaceResults(value.results);
      })}>冻结并提交</button>
      <label>交付批次 ID<input value={batchId} onChange={event => { setBatchId(event.target.value); replaceResults([]); setPreviewed(false); }} /></label>
      <button type="button" onClick={() => void operate(() => refreshBatch())}>查看批次</button>
      {page.offset > 0 && <button type="button" onClick={() => void operate(() => refreshBatch(Math.max(0, page.offset - 100)))}>上一页</button>}
      {page.offset + 100 < page.total && <button type="button" onClick={() => void operate(() => refreshBatch(page.offset + 100))}>下一页</button>}
    </fieldset>
    {targets.filter(target => target.sequenceId && !target.temporaryTake).map(target => <SeriesAudioDeliveryPanel
      key={[target.landscapeId, target.sequenceId, target.root.sourceSignature, directory, target.selectedRange].join(':')}
      source={target.root} sequenceId={target.sequenceId} directory={directory} selectedRange={target.selectedRange} />)}
    {!!results.length && <ol>{results.map(row => {
      const queue = 'queue' in row ? row.queue : undefined;
      const receipt = 'state' in row ? row : queue && 'state' in queue ? queue : undefined;
      const inspected = receipt && inspections[receipt.jobId];
      const inspection = receipt && inspected && inspected.outputPath === receipt.outputPath && inspected.state === receipt.state &&
        inspected.series.sourceSignature === receipt.series?.sourceSignature &&
        (!inspected.audioWindow || inspected.attempts === receipt.attempts) ? inspected : undefined;
      const handback = inspection?.handback;
      const frozenCoverage = handback?.frozenCoverage;
      const coverage = frozenCoverage?.status === 'frozen' && receipt && frozenCoverage.capturedAt === receipt.capturedAt &&
        frozenCoverage.revision === receipt.revision && frozenCoverage.attempts === receipt.attempts ? frozenCoverage.coverage : undefined;
      const error = receipt?.reason ?? ('error' in row ? row.error : undefined);
      const series = 'series' in row ? row.series : receipt?.series;
      const pending = handback?.temporaryDecision;
      const actual = pending?.originalAppearance;
      const sample = series?.temporaryTake;
      const verifiedSource = inspection?.verification === 'verified' && handback?.savedProject.status === 'frozen-version' &&
        handback.savedProject.editorHasUnsavedChanges === false && receipt && series &&
        inspection.series.batchId === series.batchId && inspection.series.requestFingerprint === series.requestFingerprint;
      const located = verifiedSource && pending && actual && sample &&
        actual.projectId === receipt.projectId && actual.projectRoot === series?.projectRoot &&
        actual.sequenceId === series?.sequenceId && actual.occurrenceId === sample.occurrenceId && actual.shotId === sample.shotId &&
        pending.sampleTakeId === sample.takeId && pending.sampleTakeName === sample.takeName && pending.reason === sample.reason ? pending : undefined;
      const failedSource = 'projectRoot' in row ? targets.find(target => target.root.root === row.projectRoot &&
        ('sequenceId' in row ? row.sequenceId ?? '' : '') === target.sequenceId) : undefined;
      const sequenceName = series?.sequenceName ?? ('sequenceName' in row ? row.sequenceName : undefined) ??
        failedSource?.root.sequences.find(sequence => sequence.id === failedSource.sequenceId)?.name ??
        ('sequenceId' in row && row.sequenceId ? '所选剪法（未能读取名称）' : undefined);
      const presetName = series?.presetName ?? ('presetName' in row ? row.presetName : undefined);
      const status = error && (/^[A-Z][A-Z_]+$/u.test(error) ? queueProblem(error) : error);
      const inspect = (audioWindow?: { startMs: number; endMs: number }, reviewRangeOffset?: number) => {
        if (!receipt?.series) return;
        void operate(async () => {
          // Until a new check completes, a previously verified artifact need
          // not still be there. Clear this row and its locator before I/O.
          setInspections(previous => {
            if (!previous[receipt.jobId]) return previous;
            const remaining = { ...previous };
            delete remaining[receipt.jobId];
            return remaining;
          });
          const value = await run({ kind: 'inspect-artifact', jobId: receipt.jobId, ...(audioWindow && { audioWindow }), ...(reviewRangeOffset !== undefined && { reviewRangeOffset }) });
          if (!('verification' in value) || value.jobId !== receipt.jobId) throw new Error('未收到这一份的文件核对结果。');
          setInspections(previous => ({ ...previous, [receipt.jobId]: value }));
        });
      };
      const tailEnd = Math.floor(receipt?.media?.durationMs ?? 0);
      return <li key={row.jobId}>
        {[failedSource?.root.name ?? ('projectName' in row ? row.projectName : undefined), sequenceName, presetName,
          'format' in row && row.format?.toUpperCase(), 'outputPath' in row && row.outputPath,
          receipt && queueStateLabels[receipt.state]].filter(Boolean).join(' · ')}
        {series?.temporaryTake && <span> · 未决试映：{series.temporaryTake.takeName} · {series.temporaryTake.reason}</span>}
        {series?.approval && <span> · {series.review?.status === 'known-gaps' ? '缺项样片，不是正式成片' : series.approval.kind === 'master' ? '要求母版，待核对实际文件' : '可审粗剪，不是母版'}</span>}
        {series?.review?.status === 'known-gaps' && <span> · 含待核对演员 {series.review.placeholderActors}、未发声或缺失对白 {series.review.silentDialogues}（演员按涉及出镜版本核对；对白按输出范围及混音核对，不是试听）</span>}
        {series?.review?.gaps?.length ? <details><summary>缺项及镜号</summary>
          {series.review.gaps.map((gap, index) => <p key={index}>镜 {gap.shotNumber} · {gap.shotName} · {gap.kind === 'cast' ? '演员' : '对白'}：{gap.label}</p>)}
          {!!series.review.omittedGaps && <p>另有 {series.review.omittedGaps} 项，请回原工程核对。</p>}
        </details> : null}
        {receipt?.series && <button type="button" disabled={busy} onClick={() => inspect()}>核对本集交回</button>}
        {receipt?.series && receipt.state === 'completed' && tailEnd > 0 &&
          <button type="button" disabled={busy} onClick={() => inspect({ startMs: Math.max(0, tailEnd - 1000), endMs: tailEnd })}>核对最后一秒声音</button>}
        {receipt?.preparationFailures?.length ? <details><summary>已保留的补交准备失败记录（{receipt.preparationFailures.length} 次）</summary>
          {receipt.preparationFailures.map((entry, index) => <p key={index}>{queueProblem(entry.reason)}</p>)}
        </details> : null}
        {receipt?.seriesUrgentNext && <span> · 下一个同批安全机会优先</span>}
        {receipt?.series && receipt.state === 'queued' && receipt.snapshotId &&
          <button type="button" disabled={busy} onClick={() => void operate(async () => {
            const urgent = !receipt.seriesUrgentNext;
            const value = await run({ kind: 'urgent-item', jobId: receipt.jobId, batchId, urgent });
            if (!('capturedAt' in value) || value.jobId !== receipt.jobId) throw new Error('未收到加急回执。');
            setResults(previous => previous.map(item => item.jobId === value.jobId ? value
              : urgent && 'seriesUrgentNext' in item ? { ...item, seriesUrgentNext: undefined } : item));
          })}>{receipt.seriesUrgentNext ? '取消加急' : '优先此交付项'}</button>}
        {receipt && ['failed', 'attention', 'preparing', 'queued', 'paused', 'running'].includes(receipt.state) &&
          <button type="button" disabled={busy} onClick={() => void operate(async () => {
            const value = await run({ kind: 'cancel-item', jobId: receipt.jobId, batchId });
            if (!('capturedAt' in value) || value.jobId !== receipt.jobId) throw new Error('任务已变化，请重新核对。');
            setResults(results.map(item => item.jobId === value.jobId ? value : item));
          })}>取消这一份</button>}
        {receipt && receipt.reason !== 'VISUAL_ENGINE_CHANGED' && (receipt.snapshotId || (receipt.series?.redeliveryOf && receipt.state === 'attention' &&
          receipt.hasStarted === false && receipt.reason && receipt.reason !== 'SUBMIT_AGAIN')) &&
          ['failed', 'attention'].includes(receipt.state) &&
          <button type="button" disabled={busy} onClick={() => void operate(async () => {
            const value = await run({ kind: 'retry-item', jobId: receipt.jobId, batchId,
              ...(!receipt.snapshotId && receipt.series?.redeliveryOf ? { savedVersionOnly: true as const } : {}) });
            if (!('capturedAt' in value) || value.jobId !== receipt.jobId) throw new Error('未收到重试回执。');
            setResults(results.map(item => item.jobId === value.jobId ? value : item));
          })}>{receipt.snapshotId ? '只重试这一份冻结稿' : '仅按原保存版本恢复素材并重试补交'}</button>}
        {inspection?.jobId === row.jobId && <p>{inspection.verification === 'verified' && inspection.media
          ? `${inspection.media.width}×${inspection.media.height} · ${inspection.media.fps} fps · ${inspection.media.durationMs / 1000} 秒 · ${inspection.media.frames ?? '未知'} 帧 · ${inspection.media.audio ?? '无音轨'} · 原交付文件身份已核对`
          : inspection.verification === 'changed-or-unavailable' ? '当前文件已更换、丢失或不可读，实际媒体未知。'
            : inspection.verification === 'not-completed' ? '此项尚未完成。' : '没有足够的实际媒体证据。'}</p>}
        {handback && <div aria-label="本机交回检查">
          {handback.deliveryQualification && <p>{{
            'missing-content-sample': '缺关键内容：仅作标缺样片，继续编辑原工程。',
            'review-sample': '审片样片，不是正式成片。',
            'technical-pending': '正式技术资格待核对，保留现有结果。',
            'technical-verified': '本次规格与文件技术核对通过；原速声画及导演签收待验。',
          }[handback.deliveryQualification]}</p>}
          <p>原生工程：{{
            'frozen-version': '可重新打开，保存版与此任务的冻结来源一致。',
            'different-version': '可重新打开，但当前保存版与影片的冻结来源不同；保留历史影片。',
            'missing': '缺少原生工程或其保存文件；先恢复这集工程，影片结果单独保留。',
            'unreadable': '原生工程不可读；检查磁盘或恢复备份，再核对这一集。',
            'wrong-project': '原目录已换成其他工程；请恢复原工程，不按同名文件认领。',
            'changed-during-check': '核对期间工程已变化；重新读取本集保存版。',
          }[handback.savedProject.status]}{handback.savedProject.editorHasUnsavedChanges ? ' 此工程还有未保存的编辑。' : ''}</p>
          {handback.file === 'missing' && <p>影片文件缺失；不将历史回执当作当前文件证明。</p>}
          {(receipt?.series?.approval?.kind === 'rough-cut' || receipt?.series?.approval?.kind === 'master') &&
            !receipt.series.temporaryTake && !receipt.series.bake &&
            !receipt.series.redeliveryOf && !!receipt.series.mediaFingerprint && !receipt.series.audioStem && !receipt.retargets?.some(change => change.state === 'applied') &&
            handback.file === 'missing' && handback.savedProject.status === 'frozen-version' &&
            handback.savedProject.editorHasUnsavedChanges !== undefined && <>
              <button type="button" disabled={busy} onClick={() => setRedelivery({ jobId: receipt.jobId, newJobId: crypto.randomUUID(), outputPath: '' })}>补交这一份{receipt.series.approval.kind === 'master' ? '母版' : '粗剪'}</button>
              {redelivery?.jobId === receipt.jobId && <fieldset disabled={busy}>
                <legend>仅按原已保存版本重新冻结；保留原交付及其他集，不含未保存编辑</legend>
                <label>新的影片绝对路径<input value={redelivery.outputPath} onChange={event =>
                  setRedelivery({ ...redelivery, outputPath: event.target.value })} /></label>
                <button type="button" onClick={() => void operate(async () => {
                  const value = await run({ kind: 'redeliver-missing', jobId: receipt.jobId, batchId,
                    newJobId: redelivery.newJobId, outputPath: redelivery.outputPath.trim(), expectedSourceSignature: receipt.series!.sourceSignature,
                    savedVersionOnly: true });
                  if (!('capturedAt' in value) || value.jobId !== redelivery.newJobId) throw new Error('没有收到该集补交回执。');
                  setResults(previous => [...previous.filter(item => item.jobId !== value.jobId), value]);
                  setRedelivery(undefined);
                })}>确认新目标并补交</button>
              </fieldset>}
            </>}
          {handback.file === 'missing' && handback.savedProject.status === 'different-version' &&
            <p>原保存版本已不同，不能按当前工程冒充原片；如需新版本，请通过上方系列交付重新选择并确认规格。</p>}
          {receipt?.series?.redeliveryOf && <p>独立补交任务；不作为原交付文件的证明。</p>}
          {handback.file === 'retargeted-verified' && <p>已核对调整目标后的文件；不将这次核对当作最初交付的文件证明。</p>}
          <p>声音：{handback.audioTrack === 'recorded-present' ? '交付时探测到音轨，未实听核对声道、内容或片尾。'
            : handback.audioTrack === 'recorded-absent' ? '交付时未探测到音轨。' : '没有可核对的音轨证据。'}
            {' '}待决候选仍未解决；回执不代表已经采纳。</p>
          {coverage ? <details><summary>冻结成片核验范围 · {coverage.rangeTotal} 条声明</summary>
            <p>冻结 {coverage.expectedFrames} 帧；实际记录 {coverage.recordedFrames ?? '未知'} 帧。核验为人工声明及媒体探测，不代表整片签收。</p>
            {coverage.occurrences.map(entry => <div key={entry.occurrenceId}>出镜 {entry.index + 1} · {entry.shotName} ·
              {' '}画面 {entry.unchecked.picture.length}、声音 {entry.unchecked.sound.length}、字幕 {entry.unchecked.subtitles.length}、切口 {entry.unchecked.cuts.length} 段未核</div>)}
            {coverage.ranges.map(({ declaration, status, position }, index) => {
              const rangeIndex = coverage.rangeOffset + index;
              const scene = handback.reviewTargets?.find(item => item.rangeIndex === rangeIndex)?.scene;
              const canOpen = verifiedSource && scene && status === 'bound' && position && declaration.disposition === 'unresolved' &&
                scene.projectId === receipt.projectId && scene.projectRoot === series.projectRoot && scene.savedAt === series.sourceUpdatedAt &&
                scene.sequenceId === series.sequenceId && scene.profileId === series.profileId &&
                scene.occurrenceId === declaration.occurrenceId && position.frameIndex === declaration.startFrame &&
                scene.occurrenceId === position.occurrenceId && scene.shotId === position.shotId &&
                scene.takeId === position.takeId && scene.reviewPosition.sequenceTimeMs === position.sequenceTimeMs &&
                scene.reviewPosition.sourceTimeMs === position.sourceTimeMs;
              return <p key={rangeIndex}>
                {declaration.disposition === 'unresolved' ? '待决' : declaration.disposition === 'intentional' ? '有意留白' : '已有过渡'} · {declaration.note} ·
                {status === 'bound' && position ? <>
                  {canOpen && onOpenScene ? <button type="button" disabled={busy} onClick={() => onOpenScene(scene)}>
                    回看第 {position.frameIndex + 1} 帧</button> : ` 成片第 ${position.frameIndex + 1} 帧`}
                  {`（${position.outputFrameMs} ms），原镜 ${position.sourceTimeMs} ms`}
                </> : ' 未定位'}</p>;
            })}
            <button type="button" disabled={busy || coverage.rangeOffset === 0} onClick={() => inspect(undefined, Math.max(0, coverage.rangeOffset - DELIVERY_REVIEW_RANGE_PAGE))}>上一页核验声明</button>
            <button type="button" disabled={busy || coverage.rangeOffset + coverage.ranges.length >= coverage.rangeTotal} onClick={() => inspect(undefined, coverage.rangeOffset + DELIVERY_REVIEW_RANGE_PAGE)}>下一页核验声明</button>
          </details> : frozenCoverage && <p>冻结成片范围证据未知；不继承其他影片的记录。</p>}
          {located ? <div>
            <p>已定位未决试映：{located.sampleTakeName} · {located.reason} ·
              {' 保存剪辑 ' + located.originalAppearance.startMs + '–' + located.originalAppearance.endMs + ' ms'}</p>
            {onOpenScene && <button type="button" disabled={busy} onClick={() => onOpenScene(located.originalAppearance)}>
              回到原出镜并暂停（不选版）
            </button>}
          </div> : sample && <p>待决项未获得可定位的确切保存版凭证；请回原工程核对。</p>}
        </div>}
        {inspection?.audioWindow && <p>影片 {inspection.audioWindow.startMs}–{inspection.audioWindow.endMs} ms：
          {{ signal: '解码检测到达到或超过阈值的声音', 'below-threshold': '完整实测样本低于静音阈值',
            'no-track': '已核对文件，交付未记录音轨', unknown: '声音证据未知或未覆盖完整范围' }[inspection.audioWindow.status]}
          （-50 dBFS，其他范围、内容及实际听感未核对）</p>}
        {inspection?.verification === 'verified' && inspection.media && renderTrace?.(inspection, coverage)}
        {'conflict' in row && row.conflict ? ' · 目标已存在，不覆盖。请换一个文件名。' : ''}
        {status ? ` · ${status}` : ''}
        {'diagnosticCode' in row && row.diagnosticCode && <details>
          <summary>技术详情</summary><code>{row.diagnosticCode}</code>
        </details>}
        {receipt && retargetable(row, batchId) && <button type="button" disabled={busy} onClick={() => {
          clearRetarget();
          setRetargetJob(receipt.jobId); setExpectedSavedAt(receipt.series?.sourceUpdatedAt ?? '');
        }}>仅给这份换目标</button>}
      </li>;
    })}</ol>}
    {retargetJob && <fieldset disabled={busy}>
      <legend>更换这一份的输出目标</legend>
      <label>新路径<input value={nextPath} onChange={event => setNextPath(event.target.value)} /></label>
      {retargetSeries?.temporaryTake && <small>文件名仍须以「-未决试映」结尾，保留原格式。</small>}
      <label>使用源版本<select value={retryMode} onChange={event => setRetryMode(event.target.value === 'reprepare' ? 'reprepare' : 'frozen')}>
        <option value="frozen">沿用冻结稿</option>{!retargetFrozenOnly && <option value="reprepare">重新准备我指定的保存版本</option>}</select></label>
      {retryMode === 'reprepare' && <label>已保存版本<input value={expectedSavedAt} onChange={event => setExpectedSavedAt(event.target.value)} /></label>}
      <button type="button" disabled={!nextPath.trim() || retryMode === 'reprepare' && !expectedSavedAt} onClick={() => void operate(async () => {
        const selected = results.find(item => item.jobId === retargetJob);
        if (!selected || !retargetable(selected, batchId)) {
          clearRetarget();
          throw new Error('这份任务已不在当前批次，请重新选择。');
        }
        const request = { jobId: retargetJob, outputPath: nextPath.trim(),
          mode: retryMode, expectedSavedAt: retryMode === 'reprepare' ? expectedSavedAt : undefined };
        const key = JSON.stringify(request);
        if (retargetAttempt.current?.key !== key) retargetAttempt.current = { key, operationId: crypto.randomUUID() };
        const attempt = retargetAttempt.current;
        const row = await run({ kind: 'retarget', request: { ...request, operationId: attempt.operationId } });
        if (!('capturedAt' in row) || row.jobId !== retargetJob) throw new Error('没有收到这份任务的换目标回执。');
        setResults(results.map(item => item.jobId === retargetJob ? row : item));
        const log = row.retargets?.find(item => item.operationId === attempt.operationId);
        if (log?.state === 'applied') clearRetarget();
        else if (log?.state === 'failed') {
          retargetAttempt.current = null;
          throw new Error(log.message && /^[A-Z][A-Z_]+$/u.test(log.message) ? queueProblem(log.message) : log.message ?? '换目标失败，没有覆盖原文件。');
        } else throw new Error('换目标仍在结算，再次确认会查询同一次操作。');
      })}>确认安全目标并重试</button>
      <button type="button" onClick={clearRetarget}>取消</button>
    </fieldset>}
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
