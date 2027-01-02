import { useState, type FormEvent } from 'react';
import { LayerService, type Layer, type Shot } from '../../../domain';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import type { LayerProceduralController } from '../../../domain/models/layerProceduralMotion';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

type Kind = LayerProceduralController['kind'];
type Point = { x: number; y: number };
const labels: Record<Kind, string> = { path: '路径跟随', contact: '接触停稳', squash: '挤压拉伸', spring: '弹性回弹' };
const service = new LayerService();
const zero = { x: 0, y: 0 };
const base = (startMs: number, endMs: number) => ({ id: crypto.randomUUID(), startMs, endMs, enabled: true, strength: 1 });
function buildController(kind: Kind, startMs: number, endMs: number, anchor: Point): LayerProceduralController {
  const common = base(startMs, endMs);
  if (kind === 'path') return { ...common, kind, speed: 'ease-in-out', curve: {
    p0: { x: -160, y: -100 }, p1: { x: -95, y: -100 }, p2: { x: -45, y: -10 }, p3: zero } };
  if (kind === 'contact') return { ...common, kind, anchor };
  if (kind === 'squash') return { ...common, kind, squeeze: 0.25, pivot: { x: 0, y: 40 } };
  return { ...common, kind, displacement: { x: 0, y: -55 }, cycles: 1.5, decay: 2 };
}
function readNumber(event: FormEvent<HTMLInputElement>) { return Number(event.currentTarget.value); }
function Numeric({ label, value, onChange, min, max, step = 1 }: {
  label: string; value: number; onChange: (value: number) => void; min?: number; max?: number; step?: number;
}) {
  return <label>{label}<input type="number" min={min} max={max} step={step} required value={value}
    onChange={event => onChange(readNumber(event))} /></label>;
}
function XY({ label, point, set }: { label: string; point: Point; set: (point: Point) => void }) {
  return <><Numeric label={`${label} X`} value={point.x} onChange={x => set({ ...point, x })} />
    <Numeric label={`${label} Y`} value={point.y} onChange={y => set({ ...point, y })} /></>;
}
function ControllerFields({ saved, shot, disabled, onSave, onToggle, onRemove }: {
  saved: LayerProceduralController; shot: Shot; disabled: boolean; onSave: (controller: LayerProceduralController) => void;
  onToggle: () => void; onRemove: () => void;
}) {
  const [row, setRow] = useState(saved);
  return <details>
    <summary>{labels[row.kind]} · {saved.startMs}–{saved.endMs} ms</summary>
    <label><input type="checkbox" disabled={disabled} checked={saved.enabled} onChange={onToggle} />启用此控制器</label>
    <form className="animation-curve-fields" onSubmit={event => {
      event.preventDefault();
      onSave({ ...row, enabled: saved.enabled });
    }}>
      <fieldset disabled={disabled} className="animation-curve-fields">
        <Numeric label="起点 (ms)" value={row.startMs} onChange={startMs => setRow({ ...row, startMs })} min={0} max={shot.durationMs - 1} />
        <Numeric label="终点 (ms)" value={row.endMs} onChange={endMs => setRow({ ...row, endMs })} min={1} max={shot.durationMs} />
        <Numeric label="力度" value={row.strength} onChange={strength => setRow({ ...row, strength })} min={0} max={1} step={0.05} />
        {row.kind === 'path' && <>
          <label>速度<select value={row.speed} onChange={event => setRow({ ...row, speed: event.target.value as typeof row.speed })}>
            <option value="constant">匀速</option><option value="ease-in-out">缓入缓出</option>
          </select></label>
          {row.repeat && <>
            <Numeric label="重复周期（帧）" value={row.repeat.periodFrames} min={2} max={240}
              onChange={periodFrames => setRow({ ...row, repeat: { ...row.repeat!, periodFrames } })} />
            <Numeric label="错峰（帧）" value={row.repeat.phaseFrames} min={0} max={row.repeat.periodFrames - 1}
              onChange={phaseFrames => setRow({ ...row, repeat: { ...row.repeat!, phaseFrames } })} />
          </>}
          {(['p0', 'p1', 'p2', 'p3'] as const).map(key => <XY key={key} label={`偏移 ${key.toUpperCase()}`} point={row.curve[key]}
            set={point => setRow({ ...row, curve: { ...row.curve, [key]: point } })} />)}
        </>}
        {row.kind === 'contact' && <XY label="接触锚（当前局部空间）" point={row.anchor} set={anchor => setRow({ ...row, anchor })} />}
        {row.kind === 'squash' && <>
          <Numeric label="纵向压缩量" value={row.squeeze} onChange={squeeze => setRow({ ...row, squeeze })} min={-0.6} max={0.8} step={0.05} />
          <XY label="画面支点" point={row.pivot} set={pivot => setRow({ ...row, pivot })} />
        </>}
        {row.kind === 'spring' && <>
          <XY label="回弹位移" point={row.displacement} set={displacement => setRow({ ...row, displacement })} />
          <Numeric label="回弹周期数" value={row.cycles} onChange={cycles => setRow({ ...row, cycles })} min={0.5} max={5} step={0.1} />
          <Numeric label="衰减" value={row.decay} onChange={decay => setRow({ ...row, decay })} min={0} max={12} step={0.1} />
        </>}
        <Button disabled={disabled} type="submit">保存控制器设置</Button>
        <Button disabled={disabled} type="button" variant="secondary" onClick={onRemove}>移除此控制器</Button>
      </fieldset>
    </form>
  </details>;
}

export function LayerProceduralMotionControl({ layer, shot }: { layer: Layer; shot: Shot }) {
  const [error, setError] = useState('');
  const timeMs = useTimelineCommittedTime();
  if (shot.backgroundLayerId === layer.id || layer.source.kind === 'control' || shot.durationMs < 2) return null;
  const rows = layer.proceduralMotion ?? [];
  const sourcePoint = { x: layer.x, y: layer.y };
  const commit = (next: readonly LayerProceduralController[]) => {
    try {
      editorProjectStore.editProject(project => {
        const live = project.shots.find(candidate => candidate.id === shot.id)?.layers.find(candidate => candidate.id === layer.id);
        if (!live || JSON.stringify(live.proceduralMotion ?? []) !== JSON.stringify(rows))
          throw new Error('此图层的控制器已变更，请重新打开设置。');
        return service.setProceduralMotion(project, shot.id, layer.id, next);
      }, '编辑图层动作控制器');
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '未能保存控制器。'); }
  };
  const startMs = Math.min(Math.max(0, Math.round(timeMs)), shot.durationMs - 1);
  const remaining = Math.max(1, shot.durationMs - startMs);
  const repeatStart = frameIndexForTimeMs(startMs);
  const repeatEnd = Math.min(repeatStart + 40, frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1)));
  return <details className="animation-key-selection inspector-layer-tool">
    <summary>动作路径与接触回弹</summary>
    <small>目标是当前图层。位置在骨骼约束前处理，挤压只改最终画面，不改原关键帧。</small>
    <div className="animation-curve-fields">
      {(['path', 'contact', 'squash', 'spring'] as const).map(kind =>
        <Button key={kind} type="button" variant="secondary" disabled={layer.locked || rows.length >= 12}
          onClick={() => commit([...rows, buildController(kind, startMs, startMs + Math.min(800, remaining), sourcePoint)])}>添加{labels[kind]}</Button>)}
      <Button type="button" variant="secondary" disabled={layer.locked || layer.source.kind !== 'asset' || rows.length > 0 || repeatEnd <= repeatStart}
        onClick={() => commit([{ ...base(frameTimeMs(repeatStart), frameTimeMs(repeatEnd)), kind: 'path', speed: 'constant',
          curve: { p0: zero, p1: { x: 20, y: -20 }, p2: { x: -20, y: -20 }, p3: zero },
          repeat: { periodFrames: 10, phaseFrames: 0 } }])}>添加闭合重复路径</Button>
      <Button type="button" variant="secondary" disabled={layer.locked || rows.length > 8 || remaining < 160}
        onClick={() => {
          const unit = Math.max(1, Math.min(1, remaining / 1_600) * 100);
          const at = (steps: number) => startMs + Math.round(steps * unit);
          commit([...rows, buildController('path', startMs, at(7), sourcePoint), buildController('squash', at(6), at(11), sourcePoint),
            buildController('contact', at(7), at(10), sourcePoint), buildController('spring', at(10), at(16), sourcePoint)]);
        }}>套用落地、停稳与回弹</Button>
    </div>
    {rows.map(row => <ControllerFields key={JSON.stringify(row)} saved={row} shot={shot} disabled={layer.locked}
      onSave={change => commit(rows.map(entry => entry.id === change.id ? change : entry))}
      onToggle={() => commit(rows.map(entry => entry.id === row.id ? { ...entry, enabled: !entry.enabled } : entry))}
      onRemove={() => commit(rows.filter(entry => entry.id !== row.id))} />)}
    {error && <p role="alert">{error}</p>}
  </details>;
}
