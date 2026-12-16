import { useState } from 'react';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../shared/export-output-profile';
import type { SeriesDeliveryAction } from '../../shared/series-delivery-api';

type Offer = { id: string; name: string; presentations?: { id: string; name: string; width: number; height: number }[] };
type Source = { root: string; projectId: string; name: string; updatedAt: string; sequences: Offer[] };
type Target = { root: Source; sequenceId: string; landscapeId: string; portraitId: string; portraitProfile?: string; landscapeProfile?: string };
const starter = (paths: string[]) => paths.join('\n');

export function SeriesDeliveryPanel({ roots = [] }: { roots?: string[] }) {
  const [paths, setPaths] = useState(starter(roots));
  const [targets, setTargets] = useState<Target[]>([]);
  const [directory, setDirectory] = useState('');
  const [pattern, setPattern] = useState('{order}-{episode}-{sequence}-{preset}');
  const [batchId, setBatchId] = useState<string>(() => crypto.randomUUID());
  const [fps, setFps] = useState<24 | 25 | 30 | 50 | 60>(24);
  const [format, setFormat] = useState<'mp4' | 'webm'>('mp4');
  const [startPaused, setPaused] = useState(false);
  const [results, setResults] = useState<Record<string, unknown>[]>([]);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [previewed, setPreviewed] = useState(false);
  const [retargetJob, setRetargetJob] = useState('');
  const [nextPath, setNextPath] = useState('');
  const [retryMode, setRetryMode] = useState<'frozen' | 'reprepare'>('frozen');
  const [expectedSavedAt, setExpectedSavedAt] = useState('');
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
  function targetFor(kind: 'preview' | 'submit'): SeriesDeliveryAction {
    return { kind, batch: { batchId, directory, pattern, startPaused, sources: targets.map(target => ({
      projectRoot: target.root.root, projectId: target.root.projectId, expectedUpdatedAt: target.root.updatedAt,
      sequenceId: target.sequenceId || undefined,
      presets: [
        { id: target.landscapeId, label: '横版', format, profileId: target.landscapeProfile,
          output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1920, height: 1080, fit: 'fit', fps } },
        { id: target.portraitId, label: '竖版', format, profileId: target.portraitProfile,
          output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1080, height: 1920, fit: 'crop', fps } },
      ],
    })) } };
  }
  return <details>
    <summary>跨工程批量交付横版和竖版</summary>
    <fieldset disabled={busy}>
      <label>已保存工程路径，每行一个<textarea value={paths} rows={3} onChange={event => { setPaths(event.target.value); setPreviewed(false); }} /></label>
      {roots.length > 0 && <button type="button" onClick={() => { setPaths(starter(roots)); setPreviewed(false); }}>载入本批分集</button>}
      <button type="button" disabled={!paths.trim()} onClick={() => void operate(async () => {
        const loaded: Target[] = [];
        for (const root of [...new Set(paths.split('\n').map(line => line.trim()).filter(Boolean))].slice(0, 30)) {
          const model = await run({ kind: 'list-source', root }) as unknown as Source;
          const sequence = model.sequences[0];
          loaded.push({ root: model, sequenceId: sequence?.id ?? '', landscapeId: crypto.randomUUID(), portraitId: crypto.randomUUID(),
            landscapeProfile: sequence?.presentations?.find(row => row.width > row.height)?.id,
            portraitProfile: sequence?.presentations?.find(row => row.height > row.width)?.id });
        }
        setTargets(loaded); setPreviewed(false);
      })}>读取已保存工程与序列</button>
      {targets.map((target, index) => {
        const options = target.root.sequences;
        const profileOptions = options.find(row => row.id === target.sequenceId)?.presentations ?? [];
        const patch = (change: Partial<Target>) => { setTargets(targets.map((row, i) => i === index ? { ...row, ...change } : row)); setPreviewed(false); };
        return <fieldset key={target.root.root}><legend>{target.root.name}</legend>
          <label>交付剪法<select value={target.sequenceId} onChange={event => patch({
            sequenceId: event.target.value, portraitProfile: undefined, landscapeProfile: undefined,
          })}><option value="">原镜头顺序</option>
            {options.map(seq => <option key={seq.id} value={seq.id}>{seq.name}</option>)}
          </select></label>
          {([['landscapeProfile', '横版规格'], ['portraitProfile', '竖版规格']] as const).map(([key, label]) =>
            <label key={key}>{label}<select value={target[key] ?? ''} onChange={event => patch({ [key]: event.target.value || undefined })}>
              <option value="">默认画幅和取景</option>
              {profileOptions.map(opt => <option key={opt.id} value={opt.id}>{opt.name} · {opt.width}×{opt.height}</option>)}
            </select></label>)}
        </fieldset>;
      })}
      <label>输出目录<input value={directory} onChange={event => { setDirectory(event.target.value); setPreviewed(false); }} /></label>
      <label>文件名规则<input value={pattern} onChange={event => { setPattern(event.target.value); setPreviewed(false); }} /></label>
      <label>编码格式<select value={format} onChange={event => { setFormat(event.target.value === 'webm' ? 'webm' : 'mp4'); setPreviewed(false); }}>
        <option value="mp4">MP4</option><option value="webm">WebM</option></select></label>
      <label>帧率<select value={fps} onChange={event => { setFps(Number(event.target.value) as typeof fps); setPreviewed(false); }}>
        {[24, 25, 30, 50, 60].map(option => <option key={option} value={option}>{option}</option>)}</select></label>
      <label><input type="checkbox" checked={startPaused} onChange={event => { setPaused(event.target.checked); setPreviewed(false); }} />入队后先暂停</label>
      <button type="button" disabled={!directory || !targets.length} onClick={() => void operate(async () => {
        const { results: list } = await run(targetFor('preview'));
        setResults(list as Record<string, unknown>[]); setPreviewed(true);
      })}>预览输出路径和冲突</button>
      <button type="button" disabled={!previewed} onClick={() => void operate(async () => {
        const { results: list } = await run(targetFor('submit'));
        setResults(list as Record<string, unknown>[]);
      })}>冻结并提交</button>
      <label>交付批次 ID<input value={batchId} onChange={event => { setBatchId(event.target.value); setPreviewed(false); }} /></label>
      <button type="button" onClick={() => void operate(async () => {
        const { items } = await run({ kind: 'status', batchId });
        setResults(items as Record<string, unknown>[]);
      })}>查看批次</button>
    </fieldset>
    {!!results.length && <ol>{results.map((row, index) => <li key={String(row.jobId ?? index)}>
      {String(row.projectName ?? '')} · {String(row.outputPath ?? '')} · {String(row.state ?? ((row.queue as { state?: string })?.state) ?? '')}
      {row.conflict ? ' · 目标已存在，不覆盖' : ''}{row.reason ? ` · ${String(row.reason)}` : ''}
      {row.error ? ` · ${String(row.error)}` : ''}
      {['attention', 'failed', 'paused'].includes(String(row.state)) && <button type="button" onClick={() => {
        setRetargetJob(String(row.jobId)); setNextPath(''); setRetryMode('frozen');
        setExpectedSavedAt(String((row.series as { sourceUpdatedAt?: string } | undefined)?.sourceUpdatedAt ?? ''));
      }}>仅给这份换目标</button>}
    </li>)}</ol>}
    {retargetJob && <fieldset disabled={busy}>
      <legend>更换这一份的输出目标</legend>
      <label>新路径<input value={nextPath} onChange={event => setNextPath(event.target.value)} /></label>
      <label>使用源版本<select value={retryMode} onChange={event => setRetryMode(event.target.value === 'reprepare' ? 'reprepare' : 'frozen')}>
        <option value="frozen">沿用冻结稿</option><option value="reprepare">重新准备我指定的保存版本</option></select></label>
      {retryMode === 'reprepare' && <label>已保存版本<input value={expectedSavedAt} onChange={event => setExpectedSavedAt(event.target.value)} /></label>}
      <button type="button" disabled={!nextPath.trim() || retryMode === 'reprepare' && !expectedSavedAt} onClick={() => void operate(async () => {
        const row = await run({ kind: 'retarget', request: { jobId: retargetJob, operationId: crypto.randomUUID(), outputPath: nextPath,
          mode: retryMode, expectedSavedAt: retryMode === 'reprepare' ? expectedSavedAt : undefined } });
        setResults(results.map(item => item.jobId === retargetJob ? row : item));
        setRetargetJob('');
      })}>确认安全目标并重试</button>
      <button type="button" onClick={() => setRetargetJob('')}>取消</button>
    </fieldset>}
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
