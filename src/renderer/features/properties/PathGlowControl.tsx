import { useEffect, useState } from 'react';
import type { Layer, Shot } from '../../../domain';
import { supportsLayerPathGlow } from '../../../domain/models/layer';
import type { ImageAsset } from '../../../domain/models/asset';
import { PathGlowPhasesSchema, type LayerEffectEntry, type PathGlowPhases } from '../../../domain/models/layerEffectStack';
import { editLayerEffectStack, inspectPathGlowPhases, pathGlowPhaseFields } from '../../../domain/services/LayerEffectStackService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { thumbnailStateFromResponse } from '../assets/AssetCard';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; timeMs: number; suspended: boolean };
type Point = { x: number; y: number };

export function PathGlowControl(props: Props) {
  const { snapshot, layer } = props;
  const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
  const asset = snapshot.project.assets.find(row => row.id === assetId && row.kind === 'image');
  if (!asset || asset.kind !== 'image' || layer.id === props.shot.backgroundLayerId) return null;
  if (!supportsLayerPathGlow(layer)) return <p role="note">局部路径光效暂不支持已注册校准或变形的图片图层。</p>;
  // Local coordinates belong to the specific artwork in one open editor instance.
  // Neither a project revision nor a layer's world transform changes that target.
  const target = JSON.stringify([editorProjectStore.getProjectInstanceId(), snapshot.projectRoot, snapshot.project.id,
    props.shot.id, layer.id, layer.source, asset.id, asset.relativePath, asset.sha256, asset.width, asset.height]);
  return <TargetPathGlowControl key={target} {...props} asset={asset} />;
}

function TargetPathGlowControl(props: Props & { asset: ImageAsset }) {
  const { layer, asset } = props;
  const effects = layer.effectStack?.filter(row => row.settings.kind === 'path-glow') ?? [];
  const [chosen, setChosen] = useState(() => ({ id: effects[0]?.id ?? 'new', revision: props.snapshot.revision }));
  const choose = (id: string) => setChosen({ id, revision: props.snapshot.revision });
  const existing = effects.find(row => row.id === chosen.id);
  // Reconcile a removed selection before committing the fresh-path editor,
  // but wait for a newer snapshot when our own save just created its ID.
  if (chosen.id !== 'new' && !existing && chosen.revision !== props.snapshot.revision) choose('new');
  return <details className="animation-key-selection inspector-layer-tool">
    <summary>门板局部路径光效</summary>
    <label>路径光效<select value={existing?.id ?? 'new'} onChange={event => choose(event.currentTarget.value)}>
      {effects.map((effect, index) => <option key={effect.id} value={effect.id}>路径 {index + 1}</option>)}
      <option value="new">新增路径</option>
    </select></label>
    <PathDraft key={JSON.stringify([props.shot.durationMs, existing])}
      {...props} existing={existing} asset={asset} onSaved={choose} />
  </details>;
}

function PathDraft({ snapshot, shot, layer, timeMs, suspended, existing, asset, onSaved }: Props & {
  existing?: LayerEffectEntry; asset: { id: string; width: number; height: number; sha256?: string }; onSaved: (id: string) => void;
}) {
  const saved = existing?.settings.kind === 'path-glow' ? existing.settings : undefined;
  const sortedKeys = (property: string) => existing?.keys?.filter(key => key.property === property).sort((a,b) => a.timeMs - b.timeMs) ?? [];
  const progress = sortedKeys('progress'), strength = sortedKeys('strength');
  const end = Math.min(shot.durationMs, Math.max(3, timeMs + 1000));
  const start = Math.min(timeMs, Math.max(0, end - 3));
  // Reserve up to 250 ms for a visible decay; on a short remainder, share
  // the available time between progression and decay instead of leaving 2 ms.
  const fade = end - Math.min(250, Math.max(1, Math.round((end - start) / 3)));
  const [{ phases, candidates, needsConfirmation }] = useState(() => inspectPathGlowPhases(existing));
  const [original, setOriginal] = useState(() => candidates && ({
    startMs: candidates.startMs[0]!, fullMs: candidates.fullMs[0]!,
    fadeMs: candidates.fadeMs[0]!, endMs: candidates.endMs[0]!,
  }));
  const [confirmed, setConfirmed] = useState<Partial<Record<keyof PathGlowPhases, boolean>>>({});
  const incomplete = needsConfirmation?.some(([field]) => !confirmed[field]);
  const invalidOrder = original && !incomplete && !PathGlowPhasesSchema.safeParse(original).success;
  const unresolved = incomplete || invalidOrder;
  const [times, setTimes] = useState(phases ?? original ?? {
    startMs: progress[0]?.timeMs ?? start,
    fullMs: progress.at(-1)?.timeMs ?? Math.min(fade, start + 400),
    fadeMs: strength.at(-2)?.timeMs ?? fade,
    endMs: strength.at(-1)?.timeMs ?? end,
  });
  const encode = (points: Point[]) => points.map(row => `${row.x},${row.y}`).join('\n');
  const [pointText, setPointText] = useState(encode(saved?.points ?? []));
  const parsed = pointText.trim() ? pointText.trim().split(/\n/u).map(row => row.split(',').map(v => v.trim() ? Number(v) : NaN)) : [];
  const validPoints = parsed.length <= 64 && parsed.every(row => row.length === 2 && row.every(v => Number.isFinite(v) && v >= 0 && v <= 1));
  const points: Point[] = validPoints ? parsed.map(([x,y]) => ({ x: x!, y: y! })) : [];
  const setPoints = (next: Point[]) => setPointText(encode(next));
  const [style, setStyle] = useState({ width: saved?.width ?? 3, radius: saved?.radius ?? 8, color: saved?.color ?? '#ffdc65' });
  const [thumbnail, setThumbnail] = useState<string>();
  const [error, setError] = useState('');
  const instance = editorProjectStore.getProjectInstanceId();
  useEffect(() => {
    let active = true;
    setThumbnail(undefined);
    if (!window.pandaStage?.assets) return;
    void window.pandaStage.assets.readThumbnail({ projectRoot: snapshot.projectRoot, assetId: asset.id, sha256: asset.sha256 })
      .then(value => { const result = thumbnailStateFromResponse(value); if (active && result.status === 'ready') setThumbnail(result.dataUrl); })
      .catch(() => {});
    return () => { active = false; };
  }, [asset.id, asset.sha256, snapshot.projectRoot]);
  const disabled = suspended || layer.locked;
  const apply = () => {
    if (disabled || unresolved || !validPoints || points.length < 2 || editorProjectStore.getProjectInstanceId() !== instance || editorProjectStore.getEditingSnapshot() !== snapshot ||
        shotStore.getCurrentShotId() !== shot.id || selectionStore.getSelectedLayerId() !== layer.id) {
      setError('当前镜头、图层或工程版本已改变。'); return;
    }
    if (!PathGlowPhasesSchema.safeParse(times).success) {
      setError('请按起光、推进完成、开始收光、完全消退的顺序设置时间。'); return;
    }
    try {
      const result = editLayerEffectStack(snapshot.project, shot.id, [layer.id], {
        kind: 'path-glow.schedule', effectId: existing?.id, originalPhases: original, settings: { kind: 'path-glow', points, ...style, progress: 0, strength: 0 }, ...times,
      });
      const id = existing?.id ?? result.shots.find(row => row.id === shot.id)?.layers.find(row => row.id === layer.id)?.effectStack?.at(-1)?.id;
      editorProjectStore.updateProject(result, '编辑局部路径光效');
      if (id) onSaved(id);
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法保存路径光效。'); }
  };
  return <>
    <p>在原图上按顺序点出裂缝，第一点为起光点。效果随门板本地坐标运动。</p>
    {thumbnail ? <svg width="100%" viewBox={`0 0 ${asset.width} ${asset.height}`} role="img" aria-label="门板路径绘制"
      style={{ display: 'block', cursor: disabled ? 'default' : 'crosshair' }} onClick={event => {
        if (disabled || !validPoints || points.length >= 64) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const normalized = (value: number) => Math.min(1, Math.max(0, Math.round(value * 10_000) / 10_000));
        setPoints([...points, { x: normalized((event.clientX - rect.left) / rect.width), y: normalized((event.clientY - rect.top) / rect.height) }]);
      }}>
      <image href={thumbnail} width={asset.width} height={asset.height} />
      <polyline fill="none" stroke="#ffdc65" strokeWidth={3} vectorEffect="non-scaling-stroke"
        points={points.map(row => `${row.x * asset.width},${row.y * asset.height}`).join(' ')} />
      {points.map((row, index) => <circle key={index} cx={row.x * asset.width} cy={row.y * asset.height}
        r={Math.min(asset.width, asset.height) * .012} fill={index === 0 ? '#00ff66' : '#ffdc65'} />)}
    </svg> : <p>门板图片预览不可用。可用下方精确坐标修改原有路径。</p>}
    <label>局部路径坐标（0–1，每行 x,y）
      <textarea disabled={disabled} value={pointText} onChange={event => setPointText(event.currentTarget.value)} />
      {!validPoints && <span role="alert">每行输入有效的 x,y，最多 64 点。</span>}
    </label>
    <Button disabled={disabled || !points.length} onClick={() => setPoints(points.slice(0,-1))}>撤销末点</Button>
    <Button disabled={disabled || !pointText.length} onClick={() => setPoints([])}>清空路径</Button>
    {candidates && original && needsConfirmation?.map(([field, label]) =>
      <label key={field}>原{label}关键帧
        <select disabled={disabled} aria-label={`原${label}关键帧`} value={confirmed[field] ? original[field] : ''}
          onChange={event => {
            const time = Number(event.currentTarget.value);
            if (times[field] === original[field]) setTimes({ ...times, [field]: time });
            setOriginal({ ...original, [field]: time });
            setConfirmed({ ...confirmed, [field]: true });
          }}>
          <option value="" disabled>请选择</option>
          {candidates[field].map(time => <option key={time} value={time}>{time} ms</option>)}
        </select>
      </label>)}
    {invalidOrder && <p role="alert">请按起光、推进完成、开始收光、完全消退的顺序选择原关键帧。</p>}
    {pathGlowPhaseFields.map(([field,label]) =>
      <label key={field}>{label}（ms）<input disabled={disabled} type="number" step={1} min={0} max={shot.durationMs}
        value={times[field]} onChange={event => setTimes({ ...times, [field]: event.currentTarget.valueAsNumber })} /></label>)}
    {([['width','光线宽度'],['radius','光晕半径']] as const).map(([field,label]) =>
      <label key={field}>{label}<input disabled={disabled} type="number" min={field === 'width' ? 1 : 0} max={32}
        value={style[field]} onChange={event => setStyle({ ...style, [field]: event.currentTarget.valueAsNumber })} /></label>)}
    <label>颜色<input disabled={disabled} type="color" value={style.color} onChange={event => setStyle({ ...style, color: event.currentTarget.value })} /></label>
    <Button disabled={disabled || unresolved || !validPoints || points.length < 2} onClick={apply}>保存路径与四阶段</Button>
    <p>仅调整改动的阶段键，保留其他手工关键帧；门板动作、接触声与其他效果不变。禁用或复制可在有序效果中操作。</p>
    {error && <p role="alert">{error}</p>}
  </>;
}
