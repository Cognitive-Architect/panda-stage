import { ParticleAdvancedControls } from './ParticleAdvancedControls';
import { useState, useSyncExternalStore } from 'react';
import type { Layer, Project, Shot } from '../../domain';
import { DEFAULT_PARTICLE_EMITTER, isGeometricParticleAppearance, type ParticleEmitter } from '../../domain/models/particleEmitter';
import { setParticleEmitter } from '../../domain/services/ParticleEmitterService';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { useTimelineCommittedTime } from '../features/timeline/timelineUiStore';
import { Button } from '../ui';

const numberFields = [
  ['count', '每次颗数', 1, 256, 1], ['frequency', '每秒频率', 0.1, 60, 0.1],
  ['directionDeg', '方向（°）', -360, 360, 1], ['spreadDeg', '扩散角（°）', 0, 360, 1],
  ['speed', '速度（像素/秒）', 0, 4000, 1], ['speedVariation', '速度随机比例', 0, 1, 0.01],
  ['startMs', '起点（ms）', 0, 120000, 1], ['delayMs', '延迟（ms）', 0, 120000, 1],
  ['durationMs', '喷发时长（ms）', 1, 120000, 1], ['lifetimeMs', '粒子寿命（ms）', 1, 120000, 1],
  ['lifetimeVariation', '寿命随机比例', 0, 0.95, 0.01], ['size', '图片比例', 0.01, 8, 0.01],
  ['sizeVariation', '大小随机比例', 0, 0.95, 0.01], ['seed', '随机种子', 0, 0xffff_ffff, 1],
] as const;

function EmitterForm({ project, selected, shot, timeMs, disabled }: {
  project: Project; selected?: Layer; shot: Shot; timeMs: number; disabled: boolean;
}) {
  const images = project.assets.filter(row => row.kind === 'image' && !row.flaGraphicFrame);
  const [draft, setDraft] = useState<ParticleEmitter>(() => selected?.particleEmitter ??
    { ...DEFAULT_PARTICLE_EMITTER, startMs: timeMs, ...(!images.length ? { appearance: { kind: 'disc' as const, color: '#ffb75a' } } : {}) });
  const geometric = isGeometricParticleAppearance(draft.appearance);
  const [assetId, setAssetId] = useState(selected?.source.kind === 'asset' ? selected.source.assetId : '');
  const [error, setError] = useState('');
  return <form onSubmit={event => {
    event.preventDefault();
    if (disabled) return;
    try {
      const result = editorProjectStore.editProjectWithResult(project => {
        const changed = setParticleEmitter(project, shot.id, { layerId: selected?.id, assetId: assetId || (geometric ? null : undefined), emitter: draft });
        return { project: changed.project, value: changed.layer.id };
      }, selected ? '编辑粒子发射器' : '放置粒子发射器');
      selectionStore.setSelectedLayerIds([result.value], result.value);
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '未保存发射器。'); }
  }}>
    <div className="animation-curve-fields">
      <label>粒子图片<select value={assetId} onChange={event => setAssetId(event.target.value)} required={!geometric}>
        <option value="">{geometric ? '内置几何尺寸，不使用图片' : '请选择项目图片'}</option>
        {images.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>发射类型<select value={draft.mode} onChange={event => setDraft({ ...draft, mode: event.target.value as ParticleEmitter['mode'] })}>
        <option value="burst">点状爆发</option><option value="continuous">持续发射</option>
      </select></label>
      {numberFields.map(([key, label, min, max, step]) => <label key={key}>{label}
        <input type="number" required min={min} max={max} step={step} value={draft[key]}
          onChange={event => setDraft({ ...draft, [key]: Number(event.target.value) })} /></label>)}
      <label>结束行为<select value={draft.end} onChange={event => setDraft({ ...draft, end: event.target.value as ParticleEmitter['end'] })}>
        <option value="drain">剩余粒子自然消散</option><option value="cut">结束时立即隐藏</option>
      </select></label>
    </div>
    <ParticleAdvancedControls project={project} shot={shot} selected={selected} draft={draft} setDraft={setDraft} timeMs={timeMs} />
    <Button type="submit" variant="secondary" disabled={disabled || !geometric && !assetId}>{selected ? '保存发射器设置' : '在画布放置发射器'}</Button>
    {selected && (selected.source.kind === 'asset' || assetId) && <Button type="button" variant="secondary" disabled={disabled}
      onClick={() => editorProjectStore.editProject(project => setParticleEmitter(project, shot.id, { layerId: selected.id, assetId: assetId || undefined, emitter: null }).project,
        '移除发射器设置')}>恢复为普通图层</Button>}
    {images.length === 0 && !geometric && <p>纹理需要图片。也可以直接选择内置几何外观。</p>}
    {error && <p role="alert">{error}</p>}
  </form>;
}

export function ParticleEmitterControls({ disabled = false }: { disabled?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getEditingSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const selectedId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId, selectionStore.getSelectedLayerId);
  const currentTimeMs = useTimelineCommittedTime();
  const shot = snapshot?.project.shots.find(row => row.id === shotId);
  if (!snapshot || !shot) return null;
  const selected = shot.layers.find(row => row.id === selectedId && row.particleEmitter);
  return <details className="animation-key-selection">
    <summary>{selected ? `粒子发射器 · ${selected.name}` : '粒子发射器'}</summary>
    <EmitterForm key={`${shot.id}:${selected?.id ?? 'new'}:${JSON.stringify(selected?.particleEmitter ?? '')}`}
      project={snapshot.project} selected={selected} shot={shot} timeMs={currentTimeMs} disabled={disabled} />
  </details>;
}
