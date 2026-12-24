import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { OrdinaryPositionCompositionSchema } from '../../../domain/models/ordinaryLayerPerformance';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import { applyDesktopLayerKeyframe } from '../../shell/desktopAutomationLayerKeyframe';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';

export function OrdinaryPositionCompositionControl({ snapshot, shot, layer, suspended, onPreview }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, startMs: number, fullProject?: boolean) => void;
}) {
  const [first, setFirst] = useState(''), [second, setSecond] = useState('');
  const [start, setStart] = useState('0'), [end, setEnd] = useState('10'), [target, setTarget] = useState('0');
  const [mode, setMode] = useState<'override' | 'add' | 'blend' | 'off'>('override');
  const [weight, setWeight] = useState('0.5');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; instance: number | null;
    identity: string; projected: ReturnType<typeof applyDesktopLayerKeyframe>; start: number }>();
  const instance = editorProjectStore.getProjectInstanceId();
  const sources = shot.layers.filter(row => row.id !== layer.id && row.id !== shot.backgroundLayerId &&
    row.source.kind === 'asset' && row.shotMotion?.tracks.length && !row.locked);
  const identity = JSON.stringify([first, second, start, end, target, mode, weight]);
  const current = draft?.snapshot === snapshot && draft.instance === instance && draft.identity === identity ? draft : undefined;
  const run = (action: () => void) => {
    try {
      if (suspended || editorProjectStore.getEditingSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== instance || shotStore.getCurrentShotId() !== shot.id ||
        selectionStore.getSelectedLayerId() !== layer.id || snapshot.project.shots.find(row => row.id === shot.id) !== shot ||
        shot.layers.find(row => row.id === layer.id) !== layer) throw Error('图层选择或工程已改变。');
      action(); setError('');
    } catch (cause) { setDraft(undefined); setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  if (sources.length < 2 || layer.locked || layer.shotMotion?.tracks.length) return null;
  return <details><summary>组合普通位移动作</summary>
    <fieldset disabled={suspended}>
      <p>选择两条原生 X/Y 动作，同一区间按帧取样，写入空白目标。不合成其他属性。</p>
      <label>动作一<select value={first} onChange={e => setFirst(e.target.value)}><option value="">选择动作</option>
        {sources.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>动作二<select value={second} onChange={e => setSecond(e.target.value)}><option value="">选择动作</option>
        {sources.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>原区间起帧<input type="number" min={0} step={1} value={start} onChange={e => setStart(e.target.value)}/></label>
      <label>原区间末帧<input type="number" min={1} step={1} value={end} onChange={e => setEnd(e.target.value)}/></label>
      <label>目标起帧<input type="number" min={0} step={1} value={target} onChange={e => setTarget(e.target.value)}/></label>
      <label>候选<select value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
        <option value="override">动作二覆盖</option><option value="add">叠加</option><option value="blend">权重混合</option><option value="off">关闭</option>
      </select></label>
      {mode === 'blend' && <label>动作二权重<input type="number" min={0} max={1} step="any" value={weight} onChange={e => setWeight(e.target.value)}/></label>}
      <Button type="button" variant="secondary" onClick={() => run(() => {
        const input = OrdinaryPositionCompositionSchema.parse({ firstLayerId: first, secondLayerId: second,
          startFrame: Number(start), endFrame: Number(end), targetStartFrame: Number(target),
          mode, ...(mode === 'blend' && { weight: Number(weight) }) });
        const projected = applyDesktopLayerKeyframe(snapshot.project, { name: 'layer.keyframe', shotId: shot.id,
          layerId: layer.id, edit: { kind: 'compose-position', ...input } });
        setDraft({ snapshot, instance, identity, projected, start: input.targetStartFrame });
      })}>核对组合</Button>
      {current && <>
        <p>同属性冲突：{(current.projected.value.conflictProperties as string[]).join('、') || '无'}。</p>
        {onPreview && <Button type="button" variant="secondary" onClick={() => run(() =>
          onPreview(current.projected.project, frameTimeMs(current.start)))}>试看候选</Button>}
        <Button type="button" disabled={current.projected.project === snapshot.project} onClick={() => run(() => {
          editorProjectStore.editProject(() => current.projected.project, current.projected.label); setDraft(undefined);
        })}>采用此候选</Button>
        <Button type="button" variant="secondary" onClick={() => setDraft(undefined)}>取消组合</Button>
      </>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}
