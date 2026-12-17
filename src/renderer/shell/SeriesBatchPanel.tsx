import { SeriesDeliveryPanel } from './SeriesDeliveryPanel';
import { useEffect, useState } from 'react';
import type { ProjectTemplateSummary } from '../../shared/project-api';
import type { SeriesEpisodeOptions } from '../../domain/models/seriesTemplate';
import type { SeriesBatchAction, SeriesBatchReceipt, SeriesEpisodeEditing } from '../../shared/series-production-api';

export function SeriesBatchPanel({ template, directory, defaults, onOpen }: {
  template: ProjectTemplateSummary; directory: string;
  defaults: Pick<SeriesEpisodeOptions, 'resourceMode' | 'bindings' | 'storyNote'>;
  onOpen: (root: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [batchId, setBatchId] = useState<string>(() => crypto.randomUUID());
  const [rows, setRows] = useState(() => Array.from({ length: 5 }, (_, i) => ({
    episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), name: `第 ${i + 1} 集`, script: '', start: i, end: i + 1,
    bindings: {} as NonNullable<SeriesEpisodeOptions['bindings']>,
  })));
  const [receipt, setReceipt] = useState<SeriesBatchReceipt>();
  const [editing, setEditing] = useState<SeriesEpisodeEditing>();
  const [script, setScript] = useState('');
  const [shotId, setShotId] = useState('');
  const [dialogueId, setDialogueId] = useState('');
  const [recording, setRecording] = useState('');
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  async function invoke(action: SeriesBatchAction) {
    setBusy(true); setIssue('');
    try {
      const response = await window.pandaStage.project.seriesProduction(action);
      if (response.ok) { setReceipt(response.value); return response.value; }
      setIssue(response.message);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const running = receipt?.episodes.some(row => row.state === 'running' || row.state === 'pending');
  useEffect(() => {
    if (!running || !receipt || !expanded) return;
    const poll = window.setTimeout(() => void invoke({ kind: 'status', batchId: receipt.batchId }), 900);
    return () => window.clearTimeout(poll);
  }, [receipt, running, expanded]);
  const selectedEpisode = receipt?.episodes.find(row => row.episodeId === editing?.episodeId);
  const selectedShot = editing?.shots.find(row => row.id === shotId);
  const selectedDialogue = selectedShot?.dialogues.find(row => row.id === dialogueId);
  async function selectEpisode(episodeId: string) {
    if (!receipt) return;
    setEditing(undefined);
    const model = (await invoke({ kind: 'inspect-episode', batchId: receipt.batchId, episodeId }))?.editing;
    if (!model || model.episodeId !== episodeId) return;
    setEditing(model); setShotId(''); setDialogueId(''); setRecording(''); setScript('');
  }
  const request = () => {
    const versionId = template.series?.spec.versionId;
    if (!versionId) return;
    void invoke({ kind: 'submit', value: { batchId, parentDirectory: directory, templateRoot: template.templateRoot,
      episodes: rows.map((row, order) => ({ name: row.name,
        episode: { ...defaults, episodeId: row.episodeId, operationId: row.operationId, templateVersionId: versionId,
          bindings: { ...defaults.bindings, ...row.bindings },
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
          {!!template.series?.spec.slots.length && <details>
            <summary>只替换这一集的资源槽</summary>
            {template.series.spec.slots.map(slot => <label key={slot.id}>{slot.label}
              {slot.kind === 'voice' && slot.dialogueOrdinal ? ` · 第 ${slot.dialogueOrdinal} 句` : ''}
              <select value={row.bindings[slot.id] ?? ''} onChange={event => {
                const bindings = { ...row.bindings };
                if (event.target.value) bindings[slot.id] = event.target.value;
                else delete bindings[slot.id];
                setRows(rows.map(value => value === row ? { ...value, bindings } : value));
              }}>
                <option value="">沿用批次或模板默认</option>
                {template.seriesChoices?.find(choice => choice.slotId === slot.id)?.values.map(asset =>
                  <option key={asset.id} value={asset.id}>{asset.name}</option>)}
              </select>
            </label>)}
          </details>}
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
        {row.projectUpdatedAt && row.state !== 'uncertain' && <button type="button" disabled={busy || !!running}
          onClick={() => void selectEpisode(row.episodeId)}>局部续作</button>}
      </li>)}</ul>}
      {selectedEpisode && editing && <fieldset disabled={busy || !!running}>
        <legend>续作 {selectedEpisode.name}</legend>
        {editing.sourceId && <>
          <label>镜头<select value={shotId} onChange={event => {
            setShotId(event.target.value); setDialogueId(''); setRecording('');
          }}>
            <option value="">选择本次修改的镜头</option>
            {editing.shots.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          {selectedShot && <label>对白<select value={dialogueId} onChange={event => {
            setDialogueId(event.target.value); setRecording('');
          }}>
            <option value="">选择本次修改的一句对白</option>
            {selectedShot.dialogues.map(line => <option key={line.id} value={line.id}>{line.text}</option>)}
          </select></label>}
          {selectedDialogue && !selectedDialogue.hasRecording && <label>补录音频<select value={recording}
            onChange={event => setRecording(event.target.value)}>
            <option value="">不附录音</option>
            {editing.recordings.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
          </select></label>}
        </>}
        <label>补充剧本<textarea rows={4} value={script} onChange={event => setScript(event.target.value)} /></label>
        <button type="button" disabled={!script.trim() || !!editing.sourceId && !selectedDialogue} onClick={() => {
          const operationId = crypto.randomUUID();
          const update = editing.sourceId && selectedShot && selectedDialogue ? { sourceId: editing.sourceId,
            blocks: { '1': selectedShot.id }, dialogues: { '1': selectedDialogue.id },
            scope: { shotIds: [selectedShot.id], dialogueIds: [selectedDialogue.id], properties: ['dialogue' as const], operationId },
          } : undefined;
          void invoke({ kind: 'continue', value: { batchId: receipt!.batchId, episodeId: selectedEpisode.episodeId,
            operationId, expectedProjectUpdatedAt: editing.savedAt, input: { script, update, allowPartial: true,
              ...(recording ? { audioByOrdinal: { '1': { audioAssetId: recording } } } : {}) } } });
        }}>只续作这一集</button>
      </fieldset>}
      {receipt?.episodes.some(row => row.state === 'completed') && <SeriesDeliveryPanel
        roots={receipt.episodes.flatMap(row => row.state === 'completed' && row.projectRoot ? [row.projectRoot] : [])} />}
      {issue && <p role="alert">{issue}</p>}
    </>}
  </details>;
}
