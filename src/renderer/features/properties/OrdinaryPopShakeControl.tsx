import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { applySecondShakeRevision, localOrdinaryPopShakes } from '../../../domain/ordinary-layer-performance';
import { frameIndexForTimeMs, frameTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';

export function OrdinaryPopShakeControl({ snapshot, shot, layer, suspended, onPreview }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, startMs: number, fullProject?: boolean) => void;
}) {
  const records = localOrdinaryPopShakes(snapshot.project, shot.id, layer.id);
  const [selected, setSelected] = useState('');
  const [amplitude, setAmplitude] = useState('');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; instance: number | null;
    recordId: string; amplitude: number; result: ReturnType<typeof applySecondShakeRevision> }>();
  const instance = editorProjectStore.getProjectInstanceId();
  const record = records.find(row => row.id === selected);
  const current = draft?.snapshot === snapshot && draft.instance === instance && draft.recordId === selected &&
    draft.amplitude === Number(amplitude) ? draft : undefined;
  if (!records.length || layer.locked || layer.id === shot.backgroundLayerId || layer.source.kind !== 'asset') return null;
  const guard = () => {
    const source = snapshot.project.shots.find(row => row.id === shot.id);
    if (suspended || editorProjectStore.getEditingSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== instance ||
        shotStore.getCurrentShotId() !== shot.id || selectionStore.getSelectedLayerId() !== layer.id ||
        source !== shot || source.layers.find(row => row.id === layer.id) !== layer)
      throw Error('当前图层或正式工程已变化；请重新选择第二抖。');
  };
  const run = (action: () => void) => {
    try { guard(); action(); setError(''); }
    catch (cause) { setDraft(undefined); setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <details><summary>图片双抖 · 局部返工</summary>
    <fieldset disabled={suspended}>
      <label>已生成演出<select value={selected} onChange={event => {
        const next = records.find(row => row.id === event.target.value);
        setSelected(event.target.value); setAmplitude(next ? String(next.input.secondShake) : ''); setDraft(undefined); setError('');
      }}>
        <option value="">选择明确的第二抖</option>
        {records.map(row => <option key={row.id} value={row.id}>第二抖 · F{row.receipt.startFrame}–F{row.receipt.startFrame + row.receipt.shakeFrames}</option>)}
      </select></label>
      {record && <>
        <p>已留存幅度：{record.input.secondShake}</p>
        <label>第二抖幅度<input type="number" min={0.01} step="any" value={amplitude}
          onChange={event => { setAmplitude(event.target.value); setDraft(undefined); setError(''); }}/></label>
        <Button type="button" variant="secondary" disabled={!Number.isFinite(Number(amplitude)) || Number(amplitude) <= 0}
          onClick={() => run(() => setDraft({ snapshot, instance, recordId: record.id, amplitude: Number(amplitude),
            result: applySecondShakeRevision(snapshot.project, shot.id, layer.id, record.receipt, Number(amplitude)) }))}>核对第二抖</Button>
      </>}
      {current && <section aria-label="第二抖候选">
        <p>{current.result.keys.map(key => 'F' + frameIndexForTimeMs(key.timeMs) + ' · ' +
          key.timeMs + 'ms: ' + key.expectedValues['transform.offsetX'] + ' → ' + key.values['transform.offsetX']).join('；')}</p>
        {onPreview && <Button type="button" variant="secondary" onClick={() => run(() =>
          onPreview(current.result.project, frameTimeMs(record!.receipt.startFrame)))}>试看第二抖</Button>}
        <Button type="button" disabled={current.result.project === snapshot.project} onClick={() => run(() => {
          editorProjectStore.editProject(() => current.result.project, '仅返工图片第二抖'); setDraft(undefined);
        })}>仅采用此第二抖</Button>
        <Button type="button" variant="secondary" onClick={() => setDraft(undefined)}>取消第二抖预览</Button>
      </section>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}
