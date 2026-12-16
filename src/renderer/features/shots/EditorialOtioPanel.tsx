import { useState } from 'react';
import { exportEditorialOtio, importEditorialOtio, type OtioBake } from '../../../domain/editorial/otio';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../../shared/export-output-profile';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

const titles = { native: '直接交换', baked: '已烘焙', simplified: '已简化', unexchanged: '未交换', missing: '缺少媒体' } as const;
export function EditorialOtioPanel({ snapshot, sequenceId }: { snapshot: EditorProjectSnapshot; sequenceId: string }) {
  const [text, setText] = useState('');
  const [issue, setIssue] = useState('');
  const [report, setReport] = useState<ReturnType<typeof exportEditorialOtio>>();
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; plan: ReturnType<typeof importEditorialOtio> }>();
  const [simplify, setSimplify] = useState(false);
  const [includeAudio, setIncludeAudio] = useState(true);
  const [relink, setRelink] = useState<Record<string, string>>({});
  const [bakes, setBakes] = useState<Record<string, OtioBake>>({});
  const [bakePath, setBakePath] = useState('');
  const [bakeOccurrence, setBakeOccurrence] = useState('');
  const [busy, setBusy] = useState(false);
  const [operationId, setOperationId] = useState(() => crypto.randomUUID());
  const assets = snapshot.project.assets;
  function guard(action: () => void) {
    try { setIssue(''); action(); } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
  }
  function analyze() {
    setDraft({ snapshot, plan: importEditorialOtio(snapshot.project, text, { simplify, relink, operationId }) });
  }
  function saveOtio() {
    const generated = exportEditorialOtio(snapshot.project, sequenceId, { simplifyTransitions: simplify, includeAudio, bakes });
    setReport(generated);
    const objectUrl = URL.createObjectURL(new Blob([generated.text], { type: 'application/json;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = '作品剪辑.otio';
    anchor.click(); window.setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
  }

  async function bake() {
    setBusy(true); setIssue('');
    try {
      if (snapshot.dirty) throw new Error('请先保存当前工程，烘焙仅使用已保存修订。');
      const response = await window.pandaStage.exportPreparation.seriesDelivery({ kind: 'otio.bake', jobId: crypto.randomUUID(),
        projectRoot: snapshot.projectRoot, projectId: snapshot.project.id, expectedSavedAt: snapshot.project.updatedAt,
        sequenceId, occurrenceId: bakeOccurrence, outputPath: bakePath, output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION });
      if (!response.ok) throw new Error(response.message);
      if (!('originalOccurrenceId' in response.value)) throw new Error('没有收到单段烘焙回执。');
      setIssue(`已请求单段烘焙，请到队列查看状态。完成后导入这份 MP4，再绑定到原引用。任务 ${String(response.value.jobId)}`);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  return <details><summary>OpenTimelineIO 剪辑交换</summary>
    <fieldset disabled={busy}>
      <legend>导出剪辑与保真说明</legend>
      <label><input type="checkbox" checked={simplify} onChange={event => { setSimplify(event.target.checked); setDraft(undefined); }} />
        允许把非标准转场简化为叠化</label>
      <label><input type="checkbox" checked={includeAudio} onChange={event => setIncludeAudio(event.target.checked)} />包含可交换音频</label>
      <button type="button" onClick={() => guard(() => setReport(exportEditorialOtio(snapshot.project, sequenceId,
        { simplifyTransitions: simplify, includeAudio, bakes })))}>检查交换范围</button>
      <button type="button" onClick={() => guard(saveOtio)}>导出 .otio</button>
      {report && <><p>时长 {report.durationMs}ms · {report.rate} fps 时间基准</p>
        <ul>{report.findings.map((row, index) => <li key={index}>{titles[row.status]} · {row.at}：{row.details}</li>)}</ul>
        {report.bakeRequests.length > 0 && <>
          <label>只烘焙指定引用<select value={bakeOccurrence} onChange={event => setBakeOccurrence(event.target.value)}>
            <option value="">选择要烘焙的一次引用</option>
            {report.bakeRequests.map(row => <option key={row.occurrenceId} value={row.occurrenceId}>
              {row.startMs}–{row.endMs}ms · {snapshot.project.shots.find(shot => shot.id === row.shotId)?.name}
            </option>)}
          </select></label>
          <label>MP4 烘焙目标绝对路径<input value={bakePath} onChange={event => setBakePath(event.target.value)} /></label>
          <button type="button" disabled={!bakeOccurrence || !bakePath || snapshot.dirty} onClick={() => void bake()}>明确提交烘焙</button>
          {report.bakeRequests.map(row => <label key={row.occurrenceId}>绑定已导入的烘焙视频 · {row.startMs}ms
            <select value={bakes[row.occurrenceId]?.assetId ?? ''} onChange={event => {
              const assetId = event.target.value;
              const next = { ...bakes };
              if (assetId) next[row.occurrenceId] = { assetId, sourceInMs: 0, sourceOutMs: row.endMs - row.startMs };
              else delete next[row.occurrenceId];
              setBakes(next);
            }}><option value="">保留原引用及不兼容报告</option>
              {assets.filter(asset => asset.kind === 'video').map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}
            </select></label>)}
        </>}
      </>}
    </fieldset>
    <fieldset disabled={busy}>
      <legend>导入为新的可编辑序列</legend>
      <label>读取 .otio 文件<input type="file" accept=".otio,application/json" onChange={event => {
        const file = event.target.files?.[0]; if (!file) return;
        if (file.size > 5_000_000) { setIssue('文件大于 5 MB。'); return; }
        void file.text().then(content => { setText(content); setOperationId(crypto.randomUUID()); setDraft(undefined); setRelink({}); },
          () => setIssue('无法读取交换文件。'));
      }} /></label>
      <label>交换文件内容<textarea rows={4} value={text} onChange={event => {
        setText(event.target.value); setOperationId(crypto.randomUUID()); setDraft(undefined); setRelink({});
      }} /></label>
      <button type="button" disabled={!text.trim()} onClick={() => guard(analyze)}>检查导入与缺少媒体</button>
      {draft && <>
        <p>预览时长 {draft.plan.durationMs}ms · {draft.plan.tracks.map(row => row.name).join(' / ')}</p>
        <ul>{draft.plan.findings.map((row, index) => <li key={index}>{titles[row.status]} · {row.at}：{row.details}
          {row.status === 'missing' && row.occurrenceId && <label>只重连这一处<select value={relink[row.occurrenceId] ?? ''}
            onChange={event => { const chosen = event.target.value, id = row.occurrenceId!; setRelink({ ...relink, [id]: chosen });
              setDraft({ snapshot, plan: importEditorialOtio(snapshot.project, text, { simplify, relink: { ...relink, [id]: chosen }, operationId }) }); }}>
            <option value="">保留占位</option>{assets.map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}
          </select></label>}
        </li>)}</ul>
        <button type="button" disabled={draft.snapshot !== snapshot} onClick={() => guard(() => {
          if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程有更新，请重新检查导入。');
          editorProjectStore.editProject(() => draft.plan.project, '导入 OTIO 剪辑'); setDraft(undefined);
        })}>导入复制序列（可撤销）</button>
      </>}
    </fieldset>
    {issue && <p role="status">{issue}</p>}
  </details>;
}
