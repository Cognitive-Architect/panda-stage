import { useState } from 'react';
import type { Layer, Shot } from '../../../domain';
import { legacyCharacterBakeExpressions } from '../../../domain/services/CharacterControllerService';
import { copyCompositionPerformanceRange } from '../../../domain/services/CompositionService';
import { bakeLayerMotionRange, editLayerMotionBake } from '../../../domain/services/ProceduralMotionBakeService';
import type { LayerProceduralController, ProceduralBakeKey } from '../../../domain/models/layerProceduralMotion';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

function BakeKeyEditor({ keypoint, disabled, save }: {
  keypoint: ProceduralBakeKey; disabled: boolean; save: (value: ProceduralBakeKey) => void;
}) {
  const [key, setKey] = useState(keypoint);
  return <form className="animation-curve-fields" onSubmit={event => { event.preventDefault(); save(key); }}>
    {(['x', 'y', 'amount'] as const).map(field => <label key={field}>{field}
      <input type="number" min={field === 'amount' ? -1 : -100_000} max={field === 'amount' ? 1 : 100_000}
        step="any" required disabled={disabled} value={key[field]}
        onChange={event => setKey({ ...key, [field]: Number(event.target.value) })} />
    </label>)}
    <Button type="submit" disabled={disabled}>改这一枚关键帧</Button>
  </form>;
}

function BakeRangeEditor({ controller, startMs, shot, layer }: {
  controller: LayerProceduralController; startMs: number; shot: Shot; layer: Layer;
}) {
  const range = controller.bakedRanges!.find(row => row.startMs === startMs)!;
  const [timeMs, setTimeMs] = useState(range.keys[0]!.timeMs);
  const [error, setError] = useState('');
  const key = range.keys.find(row => row.timeMs === timeMs) ?? range.keys[0]!;
  const apply = (sample?: ProceduralBakeKey) => {
    try {
      editorProjectStore.editProject(project => editLayerMotionBake(project, { shotId: shot.id, layerId: layer.id,
        controllerId: controller.id, startMs, key: sample }), sample ? '修改烘焙关键帧' : '还原此段由原控制器驱动');
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '未能更新烘焙片段。'); }
  };
  return <details>
    <summary>{controller.kind} · {range.startMs}–{range.endMs} ms · {range.keys.length} 个关键帧</summary>
    <label>时间<select value={key.timeMs} onChange={event => setTimeMs(Number(event.target.value))}>
      {range.keys.map(row => <option key={row.timeMs} value={row.timeMs}>{row.timeMs} ms</option>)}
    </select></label>
    <BakeKeyEditor key={JSON.stringify(key)} keypoint={key} disabled={layer.locked} save={apply} />
    <Button disabled={layer.locked} type="button" variant="secondary" onClick={() => apply()}>还原区间驱动</Button>
    {error && <p role="alert">{error}</p>}
  </details>;
}

export function PerformanceRangeBakeControl({ layer, shot }: { layer: Layer; shot: Shot }) {
  const timelineMs = useTimelineCommittedTime();
  const [range, setRange] = useState({ startMs: Math.min(Math.round(timelineMs), shot.durationMs - 1), endMs: shot.durationMs });
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState(`${layer.name} · 可编辑片段`);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const project = editorProjectStore.getSnapshot()?.project;
  const character = project?.characters.find(row => row.id === characterId);
  const [legacySelected, setLegacySelected] = useState<Record<string, string[]>>({});
  const characterControllers = character?.mode === 'adaptive-parts' ? character.controllers ?? [] : [];
  const controllers = layer.proceduralMotion ?? [];
  if (!controllers.length && !characterControllers.length) return null;
  const options = [...controllers.filter(row => row.enabled).map(row => ({ id: row.id, label: row.kind, type: 'procedural' })),
    ...characterControllers.map(row => ({ id: row.id, label: row.name, type: 'character' }))];
  const run = (action: () => string) => {
    try { setMessage(action()); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '未能生成可编辑片段。'); setMessage(''); }
  };
  return <details className="animation-key-selection inspector-layer-tool">
    <summary>区间烘焙与交付片段</summary>
    <small>只接管所选控制器的选定时间。资源库中的合成保留可改来源，原镜头不被替换。</small>
    <div className="animation-curve-fields">
      <label>起点 (ms)<input type="number" min={0} max={shot.durationMs} value={range.startMs}
        onChange={event => setRange({ ...range, startMs: Number(event.target.value) })} /></label>
      <label>终点 (ms)<input type="number" min={0} max={shot.durationMs} value={range.endMs}
        onChange={event => setRange({ ...range, endMs: Number(event.target.value) })} /></label>
      {options.map(row => <label key={row.id}><input type="checkbox" disabled={layer.locked} checked={selected.includes(row.id)}
        onChange={event => setSelected(event.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id))} />{row.label}</label>)}
      <Button type="button" disabled={layer.locked || !selected.length} onClick={() => run(() => {
        const result = editorProjectStore.editProjectWithResult(project => {
          const baked = bakeLayerMotionRange(project, { shotId: shot.id, layerId: layer.id, ...range,
            proceduralIds: options.filter(row => row.type === 'procedural' && selected.includes(row.id)).map(row => row.id),
            characterControllerIds: options.filter(row => row.type === 'character' && selected.includes(row.id)).map(row => row.id),
          });
          return { project: baked.project, value: baked.keyCount };
        }, '烘焙所选表演区间');
        return `已写入 ${result.value} 枚关键帧，区间外驱动保持原样。`;
      })}>烘焙选中区间</Button>
    </div>
    {controllers.flatMap(controller => (controller.bakedRanges ?? []).map(clip =>
      <BakeRangeEditor key={`${controller.id}:${clip.startMs}`} controller={controller} startMs={clip.startMs} layer={layer} shot={shot} />))}
    {(layer.controllerUnboundRanges ?? []).map(clip => {
      const controller = characterControllers.find(row => row.id === clip.controllerId);
      if (!controller || !project) return null;
      const rangeId = `${clip.controllerId}:${clip.startMs}:${clip.endMs}`;
      const candidates = legacyCharacterBakeExpressions(project, shot, layer, clip.controllerId, clip.startMs);
      const chosen = legacySelected[rangeId] ?? [];
      return <details key={rangeId}>
        <summary>{controller.name} · {clip.startMs}–{clip.endMs} ms · 角色控制器</summary>
        <small>可在时间轴编辑这段关键帧。还原会移除该段烘焙，重新使用原驱动。</small>
        {candidates.length > 0 && <fieldset disabled={layer.locked}>
          <legend>旧表情没有归属，只勾选要移除的项（未勾选的会保留）</legend>
          {candidates.map(event => <label key={event.id}><input type="checkbox" checked={chosen.includes(event.id)}
            onChange={e => setLegacySelected({ ...legacySelected, [rangeId]: e.target.checked
              ? [...chosen, event.id] : chosen.filter(id => id !== event.id) })} />
            {character?.expressions?.find(expr => expr.id === event.expressionId)?.name ?? event.expressionId}
            {' · '}{event.startMs}–{event.endMs} ms</label>)}
        </fieldset>}
        <Button type="button" variant="secondary" disabled={layer.locked} onClick={() => run(() => {
          editorProjectStore.editProject(project => editLayerMotionBake(project, {
            shotId: shot.id, layerId: layer.id, controllerId: clip.controllerId, startMs: clip.startMs,
            ...(candidates.length ? { legacyExpressionIds: chosen } : {}),
          }), '还原此段角色控制器驱动');
          return '已还原此段，其他烘焙区间不变。';
        })}>还原区间驱动</Button>
      </details>;
    })}
    <div className="animation-curve-fields">
      <label>交付合成名称<input value={name} onChange={event => setName(event.target.value)} /></label>
      <Button type="button" variant="secondary" disabled={!name.trim()} onClick={() => run(() => {
        editorProjectStore.editProject(project => copyCompositionPerformanceRange(project, shot.id, {
          layerIds: [layer.id], name: name.trim(), ...range,
        }).project, '创建可发布的表演合成片段');
        return `已创建「${name.trim()}」。可在全局资源库按合成发布，原镜头未替换。`;
      })}>复制为可发布的合成</Button>
    </div>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
