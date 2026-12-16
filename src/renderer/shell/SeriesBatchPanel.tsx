import { SeriesDeliveryPanel } from './SeriesDeliveryPanel';
import { useEffect, useState } from 'react';
import type { ProjectTemplateSummary } from '../../shared/project-api';
import { GenesisScriptUpdateRequestSchema } from '../../shared/genesis-script-api';
import type { SeriesEpisodeOptions } from '../../domain/models/seriesTemplate';
import type { SeriesBatchAction, SeriesBatchReceipt } from '../../shared/series-production-api';

export function SeriesBatchPanel({ template, directory, defaults, onOpen }: {
  template: ProjectTemplateSummary; directory: string;
  defaults: Pick<SeriesEpisodeOptions, 'resourceMode' | 'bindings' | 'storyNote'>;
  onOpen: (root: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [batchId, setBatchId] = useState<string>(() => crypto.randomUUID());
  const [rows, setRows] = useState(() => Array.from({ length: 5 }, (_, i) => ({
    episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), name: `第 ${i + 1} 集`, script: '', start: i, end: i + 1,
  })));
  const [receipt, setReceipt] = useState<SeriesBatchReceipt>();
  const [reflection, setReflection] = useState('');
  const [script, setScript] = useState('');
  const [update, setUpdate] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  async function invoke(action: SeriesBatchAction) {
    setBusy(true); setIssue('');
    try {
      const response = await window.pandaStage.project.seriesProduction(action);
      if (response.ok) setReceipt(response.value); else setIssue(response.message);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const running = receipt?.episodes.some(row => row.state === 'running' || row.state === 'pending');
  useEffect(() => {
    if (!running || !receipt || !expanded) return;
    const poll = window.setTimeout(() => void invoke({ kind: 'status', batchId: receipt.batchId }), 900);
    return () => window.clearTimeout(poll);
  }, [receipt, running, expanded]);
  const selectedEpisode = receipt?.episodes.find(row => row.episodeId === selected);
  const request = () => {
    const versionId = template.series?.spec.versionId;
    if (!versionId) return;
    void invoke({ kind: 'submit', value: { batchId, parentDirectory: directory, templateRoot: template.templateRoot,
      episodes: rows.map((row, order) => ({ name: row.name,
        episode: { ...defaults, episodeId: row.episodeId, operationId: row.operationId, templateVersionId: versionId,
          productionOrder: order + 1, storyStart: row.start, storyEnd: row.end },
        input: { script: row.script, allowPartial: true },
      })) } });
  };
  return <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>批量生产五个独立分集</summary>
    {expanded && <>
      <fieldset disabled={busy || !!running}>
        <legend>每集脚本和剧情范围</legend>
        {rows.map((row, i) => <fieldset key={row.episodeId}>
          <legend>制作顺序 {i + 1}</legend>
          <label>工程名<input value={row.name} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, name: event.target.value } : value))} /></label>
          <label>剧本<textarea rows={3} value={row.script} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, script: event.target.value } : value))} /></label>
          <label>剧情起点<input type="number" min={0} value={row.start} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, start: Number(event.target.value) } : value))} /></label>
          <label>剧情终点<input type="number" min={1} value={row.end} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, end: Number(event.target.value) } : value))} /></label>
        </fieldset>)}
        <button type="button" disabled={!directory || rows.some(row => !row.name.trim() || !row.script.trim())} onClick={request}>提交五集</button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>查询与恢复</legend>
        <label>批次 ID<input value={batchId} onChange={event => setBatchId(event.target.value)} /></label>
        <button type="button" onClick={() => void invoke({ kind: 'status', batchId })}>查询批次</button>
        <button type="button" onClick={() => void invoke({ kind: 'recover', batchId })}>恢复待运行分集</button>
      </fieldset>
      {receipt && <ul>{receipt.episodes.map(row => <li key={row.episodeId}>{row.name} · {({
        pending: '待开始', running: '正在生产', uncertain: '保存待核对', partial: '部分完成', completed: '完成', failed: '有缺项',
      })[row.state]}
        {row.notices?.length ? <span> · {row.notices.join('；')}</span> : null}
        {row.projectRoot && <button type="button" onClick={() => onOpen(row.projectRoot!)}>打开此集</button>}
        {row.projectUpdatedAt && row.state !== 'uncertain' && <button type="button" onClick={() => {
          setSelected(row.episodeId); setReflection(row.projectUpdatedAt!);
          setUpdate(row.sourceId ? JSON.stringify({ sourceId: row.sourceId, scope: { shotIds: row.resultingShotIds?.slice(0, 1) } }, null, 2) : '');
        }}>局部续作</button>}
      </li>)}</ul>}
      {selectedEpisode && <fieldset disabled={busy || !!running}>
        <legend>续作 {selectedEpisode.name}</legend>
        <label>已保存版本<input value={reflection} onChange={event => setReflection(event.target.value)} /></label>
        <label>补充剧本<textarea rows={4} value={script} onChange={event => setScript(event.target.value)} /></label>
        <label>局部范围与正式镜头对应<textarea rows={5} value={update} onChange={event => setUpdate(event.target.value)} /></label>
        <button type="button" disabled={!script.trim() || !reflection} onClick={() => {
          try {
            const scope = update.trim() ? GenesisScriptUpdateRequestSchema.parse(JSON.parse(update)) : undefined;
            void invoke({ kind: 'continue', value: { batchId: receipt!.batchId, episodeId: selectedEpisode.episodeId,
              operationId: crypto.randomUUID(), expectedProjectUpdatedAt: reflection, input: { script, update: scope, allowPartial: true } } });
          } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
        }}>只续作这一集</button>
      </fieldset>}
      {receipt?.episodes.some(row => row.state === 'completed') && <SeriesDeliveryPanel
        roots={receipt.episodes.flatMap(row => row.state === 'completed' && row.projectRoot ? [row.projectRoot] : [])} />}
      {issue && <p role="alert">{issue}</p>}
    </>}
  </details>;
}
