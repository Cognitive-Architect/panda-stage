import { useState } from 'react';
import type { Layer, Project, Shot } from '../../domain';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { resolveLayerAttachmentTargets } from '../../domain/layer-attachment';
import { effectDrivers } from '../../domain/services/EffectCueService';
import { effectDriverTime } from '../../domain/models/effectCue';
import { particleEmitterStart } from '../../domain/particle-emitter';
import type { ParticleBlend, ParticleEmitter } from '../../domain/models/particleEmitter';
import { Button } from '../ui';

type Props = { project: Project; shot: Shot; selected?: Layer; draft: ParticleEmitter; setDraft: (value: ParticleEmitter) => void; timeMs: number };
type NumericTrack = 'frequencyKeys' | 'lifeKeys' | 'speedKeys' | 'directionKeys' | 'gravityKeys' | 'sizeKeys' | 'opacityKeys' | 'rotationKeys';
const curves = [
  ['frequencyKeys', '频率曲线（出生毫秒:每秒频率）'], ['lifeKeys', '寿命曲线（出生毫秒:倍率）'],
  ['speedKeys', '速度曲线（出生毫秒:初速）'], ['directionKeys', '方向曲线（出生毫秒:角度）'],
  ['gravityKeys', '重力曲线（出生毫秒:重力）'],
  ['sizeKeys', '尺寸曲线（寿命比例:倍率）'], ['opacityKeys', '透明度曲线（寿命比例:透明度）'],
  ['rotationKeys', '旋转曲线（寿命比例:角度）'],
] as const;
function keyRows(value: string): NonNullable<ParticleEmitter[NumericTrack]> {
  return value.split(',').map(entry => {
    const [time, amount, interpolation] = entry.trim().split(':');
    return { time: Number(time), value: Number(amount), interpolation: interpolation === 'step' || interpolation === 'ease-in' ||
      interpolation === 'ease-out' || interpolation === 'ease-in-out' ? interpolation : 'linear' };
  });
}

export function ParticleAdvancedControls({ project, shot, selected, draft, setDraft, timeMs }: Props) {
  const [error, setError] = useState('');
  const [curvesText, setCurvesText] = useState<Record<string, string>>({});
  const [keyBlend, setKeyBlend] = useState<ParticleBlend>(draft.blend ?? 'source-over');
  const patch = (update: Partial<ParticleEmitter>) => setDraft({ ...draft, ...update });
  const driver = draft.driver ? JSON.stringify(draft.driver) : '';
  const targets = shot.layers.filter(row => row.id !== selected?.id);
  const owner = targets.find(row => row.id === draft.anchor?.layerId);
  const evaluated = owner && evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === owner.id);
  const anchors = owner && evaluated ? resolveLayerAttachmentTargets(project, owner, evaluated) : [];
  const compositionId = owner?.source.kind === 'composition' ? owner.source.compositionId : undefined;
  const parameters = project.compositions?.find(row => row.id === compositionId)?.parameters?.filter(row =>
    'layerId' in row.target || 'dialogueId' in row.target);
  function flipShape(kind: NonNullable<ParticleEmitter['shape']>['kind']) {
    patch({ shape: kind === 'point' ? { kind } : kind === 'line' ? { kind, from: { x: -50, y: 0 }, to: { x: 50, y: 0 } }
      : kind === 'rectangle' ? { kind, width: 100, height: 40 } : kind === 'circle' ? { kind, radius: 40 }
      : kind === 'fan' ? { kind, radius: 40, arc: 100 } : { kind, points: [{ x: -50, y: 0 }, { x: 50, y: 0 }] } });
  }
  const shape = draft.shape;
  const schedule = draft.schedule;
  const localKeyTime = Math.round(timeMs - particleEmitterStart(draft, draft.driver ? effectDriverTime(shot, draft.driver) : undefined));
  return <details><summary>挂接、发射曲线与外观</summary>
    <div className="animation-curve-fields">
      <label>模拟空间<select value={draft.space ?? 'local'} onChange={event => patch({ space: event.target.value as ParticleEmitter['space'] })}>
        <option value="local">局部：整团随对象</option><option value="world">世界：粒子留在出生位置</option>
      </select></label>
      <label>挂接对象<select value={owner?.id ?? ''} onChange={event => {
        const id = event.target.value;
        patch({ anchor: id ? { layerId: id, target: { kind: 'object' } } : undefined });
      }}><option value="">发射器自身</option>{targets.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      {owner && <label>挂接部位<select value={JSON.stringify(draft.anchor?.target ?? { kind: 'object' })}
        onChange={event => patch({ anchor: { layerId: owner.id, target: JSON.parse(event.target.value), offset: draft.anchor?.offset } })}>
        <option value={JSON.stringify({ kind: 'object' })}>对象原点</option>
        {anchors.flatMap(row => {
          const target = row.target;
          if (target.kind === 'character-part') return [<option key={target.partId} value={JSON.stringify({ kind: 'part', partId: target.partId })}>{row.label}</option>];
          if (target.kind === 'graphic-node' && target.identityPath?.length) return [<option key={target.identityPath.join('/')}
            value={JSON.stringify({ kind: 'graphic', identityPath: target.identityPath })}>{row.label}</option>];
          return [];
        })}
        {evaluated?.characterBonePose?.map(row => <option key={row.boneId} value={JSON.stringify({ kind: 'bone', boneId: row.boneId })}>骨骼 · {row.boneId}</option>)}
        {parameters?.map(row => <option key={row.id} value={JSON.stringify({ kind: 'parameter', parameterId: row.id })}>合成参数 · {row.name}</option>)}
      </select></label>}
      {owner && (['x', 'y'] as const).map(axis => <label key={axis}>挂接偏移 {axis}<input type="number" value={draft.anchor?.offset?.[axis] ?? 0}
        onChange={event => patch({ anchor: { ...draft.anchor!, offset: { x: 0, y: 0, ...draft.anchor?.offset, [axis]: Number(event.target.value) } } })} /></label>)}
      <label>时间驱动<select value={driver} onChange={event => patch({ driver: event.target.value ? JSON.parse(event.target.value) : undefined })}>
        <option value="">按镜头时间</option>
        {effectDrivers(shot).map(row => <option key={JSON.stringify(row.driver)} value={JSON.stringify(row.driver)}>{row.label} · {row.timeMs} ms</option>)}
      </select></label>
      <label>发射形状<select value={shape?.kind ?? 'point'} onChange={event => flipShape(event.target.value as NonNullable<ParticleEmitter['shape']>['kind'])}>
        {Object.entries({ point: '点', line: '线', rectangle: '矩形', circle: '圆', fan: '扇形', path: '路径' }).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      {shape?.kind === 'rectangle' && (['width', 'height'] as const).map(key => <label key={key}>{key === 'width' ? '矩形宽度' : '矩形高度'}
        <input type="number" min={0} value={shape[key]} onChange={event => patch({ shape: { ...shape, [key]: Number(event.target.value) } })} /></label>)}
      {shape && 'radius' in shape && <label>半径<input type="number" min={0} value={shape.radius}
        onChange={event => patch({ shape: { ...shape, radius: Number(event.target.value) } })} /></label>}
      {shape?.kind === 'fan' && <label>扇形角度<input type="number" min={0} max={360} value={shape.arc}
        onChange={event => patch({ shape: { ...shape, arc: Number(event.target.value) } })} /></label>}
      {(shape?.kind === 'line' || shape?.kind === 'path') && <label>坐标点（x,y; x,y）
        <input defaultValue={(shape.kind === 'path' ? shape.points : [shape.from, shape.to]).map(row => `${row.x},${row.y}`).join('; ')}
          key={shape.kind} onBlur={event => {
            const points = event.target.value.split(';').map(row => {
              const [x, y] = row.trim().split(',');
              return { x: Number(x), y: Number(y) };
            });
            if (points.length < 2 || points.some(row => !Number.isFinite(row.x) || !Number.isFinite(row.y))) {
              setError('至少提供两个有效的 x,y 坐标点。'); return;
            }
            patch({ shape: shape.kind === 'path' ? { kind: 'path', points } : { kind: 'line', from: points[0]!, to: points[1]! } });
            setError('');
          }} /></label>}
      <label>附加发射节拍<select value={schedule?.kind ?? ''} onChange={event => patch({ schedule:
        event.target.value === 'periodic' ? { kind: 'periodic', periodMs: 400, repeats: 5 }
        : event.target.value === 'specific' ? { kind: 'specific', timesMs: [0, 500, 1000] } : undefined })}>
        <option value="">按发射类型</option><option value="periodic">周期爆发</option><option value="specific">指定时刻</option>
      </select></label>
      {schedule?.kind === 'periodic' && <><label>间隔（ms）<input type="number" min={1} value={schedule.periodMs}
        onChange={event => patch({ schedule: { ...schedule, periodMs: Number(event.target.value) } })} /></label>
        <label>重复次数<input type="number" min={1} value={schedule.repeats}
          onChange={event => patch({ schedule: { ...schedule, repeats: Number(event.target.value) } })} /></label></>}
      {schedule?.kind === 'specific' && <label>发射时刻（毫秒，逗号分隔）
        <input defaultValue={schedule.timesMs.join(', ')} onBlur={event => patch({ schedule: { ...schedule,
          timesMs: event.target.value.split(',').map(Number) } })} /></label>}
      {([['acceleration', '加速度'], ['gravity', '重力'], ['drag', '阻力'], ['spin', '自转角度/秒']] as const).map(([key, label]) =>
        <label key={key}>{label}<input type="number" step="0.1" value={draft[key] ?? 0} onChange={event => patch({ [key]: Number(event.target.value) })} /></label>)}
      <label><input type="checkbox" checked={draft.faceVelocity ?? false} onChange={event => patch({ faceVelocity: event.target.checked })} />朝向运动方向</label>
      <label>混合<select value={draft.blend ?? 'source-over'} onChange={event => patch({ blend: event.target.value as ParticleEmitter['blend'] })}>
        <option value="source-over">正常</option><option value="lighter">相加</option><option value="screen">滤色</option><option value="multiply">正片叠底</option>
      </select></label>
      <label>关键帧混合<select value={keyBlend} onChange={event => setKeyBlend(event.target.value as ParticleBlend)}>
        <option value="source-over">正常</option><option value="lighter">相加</option>
        <option value="screen">滤色</option><option value="multiply">正片叠底</option>
      </select></label>
      <Button type="button" variant="secondary" disabled={localKeyTime < 0 || localKeyTime > 120_000}
        onClick={() => patch({ blendKeys: [...(draft.blendKeys ?? []).filter(row => row.time !== localKeyTime),
          { time: localKeyTime, value: keyBlend }].sort((a, b) => a.time - b.time) })}>
        在当前帧记录所选混合
      </Button>
      {draft.blendKeys?.length ? <ul>{draft.blendKeys.map(row => <li key={row.time}>{row.time} ms · {row.value}
        <button type="button" onClick={() => {
          const next = draft.blendKeys!.filter(key => key.time !== row.time);
          patch({ blendKeys: next.length ? next : undefined });
        }}>移除此切换</button></li>)}</ul> : null}
      <label>外观<select value={draft.appearance?.kind ?? 'texture'} onChange={event => {
        const kind = event.target.value as NonNullable<ParticleEmitter['appearance']>['kind'];
        const imageIds = project.assets.filter(row => row.kind === 'image').map(row => row.id);
        const animationId = project.animations[0]?.id;
        if (kind === 'sequence') {
          if (imageIds.length) patch({ appearance: { kind, assetIds: imageIds.slice(0, 2), fps: 12, playback: 'loop' } });
        } else if (kind === 'graphic') {
          if (animationId) patch({ appearance: { kind, animationId, playback: 'loop' } });
        } else patch({ appearance: kind === 'texture' ? { kind } : { kind, color: '#ffffff' } });
      }}><option value="texture">图片纹理</option><option value="disc">椭圆</option><option value="square">矩形</option>
        <option value="streak">拖光</option><option value="sequence">图片序列</option>
        <option value="graphic" disabled={!project.animations.length}>Graphic／动画帧</option></select></label>
      {draft.appearance?.kind === 'sequence' && <><label>连续图片（项目素材顺序）<select multiple value={draft.appearance.assetIds}
        onChange={event => patch({ appearance: { ...draft.appearance as Extract<ParticleEmitter['appearance'], { kind: 'sequence' }>,
          assetIds: Array.from(event.currentTarget.selectedOptions, row => row.value) } })}>
        {project.assets.filter(row => row.kind === 'image').map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <label>纹理帧率<input type="number" min={1} max={60} value={draft.appearance.fps} onChange={event =>
          patch({ appearance: { ...draft.appearance as Extract<ParticleEmitter['appearance'], { kind: 'sequence' }>, fps: Number(event.target.value) } })} /></label></>}
      {draft.appearance?.kind === 'graphic' && <label>动画<select value={draft.appearance.animationId}
        onChange={event => patch({ appearance: { ...draft.appearance as Extract<ParticleEmitter['appearance'], { kind: 'graphic' }>,
          animationId: event.target.value } })}>
        {project.animations.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
      {draft.appearance && 'color' in draft.appearance && <label>形状颜色<input type="color" value={draft.appearance.color}
        onChange={event => patch({ appearance: { ...draft.appearance!, color: event.target.value } as ParticleEmitter['appearance'] })} /></label>}
      {curves.map(([key, label]) => <label key={key}>{label}<input placeholder="0:1, 1:0:ease-out"
        value={curvesText[key] ?? draft[key]?.map(row => `${row.time}:${row.value}:${row.interpolation}`).join(', ') ?? ''}
        onChange={event => setCurvesText({ ...curvesText, [key]: event.target.value })}
        onBlur={event => patch({ [key]: event.target.value.trim() ? keyRows(event.target.value) : undefined })} /></label>)}
      <label>颜色曲线（寿命比例:#色值）<input placeholder="0:#ffffff, 1:#ff4400"
        defaultValue={draft.colorKeys?.map(row => `${row.time}:${row.color}`).join(', ') ?? ''} onBlur={event => patch({
          colorKeys: event.target.value.trim() ? event.target.value.split(',').map(row => {
            const [time, color] = row.trim().split(':');
            return { time: Number(time), color: color ?? '', interpolation: 'linear' as const };
          }) : undefined,
        })} /></label>
    </div>
    <div aria-label="粒子效果起点">
      <Button type="button" variant="secondary" onClick={() => patch({ mode: 'continuous', gravity: -60, drag: 1.2, speed: 60,
        count: 6, appearance: { kind: 'disc', color: '#959398' }, lifetimeMs: 1400, space: 'world' })}>烟尘</Button>
      <Button type="button" variant="secondary" onClick={() => patch({ mode: 'continuous', gravity: -170, speed: 190, count: 10,
        blend: 'lighter', appearance: { kind: 'streak', color: '#ffbb55' }, lifetimeMs: 480, faceVelocity: true })}>火花</Button>
      <Button type="button" variant="secondary" onClick={() => patch({ mode: 'burst', gravity: 460, speed: 300, count: 14,
        appearance: { kind: 'square', color: '#8ddcff' }, lifetimeMs: 900, spin: 170, space: 'world' })}>碎片／液滴</Button>
      <Button type="button" variant="secondary" onClick={() => patch({ mode: 'continuous', gravity: 120, directionDeg: 90, speed: 140,
        shape: { kind: 'line', from: { x: -600, y: -100 }, to: { x: 600, y: -100 } }, count: 8, appearance: { kind: 'disc', color: '#eef9ff' } })}>雨雪／落叶</Button>
      <Button type="button" variant="secondary" onClick={() => patch({ mode: 'continuous', gravity: 0, drag: 2, speed: 65,
        appearance: { kind: 'disc', color: '#bd92ff' }, blend: 'lighter', lifetimeMs: 800, space: 'local' })}>魔法能量</Button>
    </div>
    {error && <p role="alert">{error}</p>}
  </details>;
}
