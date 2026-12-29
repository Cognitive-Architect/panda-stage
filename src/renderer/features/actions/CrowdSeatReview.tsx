import { useCallback, useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import type { Project, Shot } from '../../../domain';
import { crowdReviewFrames, crowdVisibility } from '../../../domain/actions/crowd-visibility';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../../domain/layer-parent-space';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../../shared/affine-matrix';
import { prepareShotCamera } from '../../../domain/shot-camera';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import { evaluateExportShotAtTime } from '../../../export-renderer/evaluateExportShotAtTime';
import { buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import { CanvasStage } from '../../stage/CanvasStage';
import { editorProjectStore } from '../../stores/EditorProjectStore';

type Props = { project: Project; shot: Shot; frame: number };
export function CrowdSeatReview({ project, shot, frame, ids }: Props & { ids: string[] }) {
  const [first, setFirst] = useState(ids[0]), [second, setSecond] = useState(ids[1]);
  const [sample, setSample] = useState(frame);
  const [open, setOpen] = useState(false);
  if (ids.length < 2) return null;
  const a = ids.find(id => id === first) ?? ids[0]!;
  const b = ids.find(id => id === second && id !== a) ?? ids.find(id => id !== a)!;
  const options = ids.map(id => <option value={id} key={id}>{shot.layers.find(layer => layer.id === id)?.name}</option>);
  const max = Math.ceil(shot.durationMs * project.fps / 1000) - 1;
  const keys = crowdReviewFrames(project, shot, [a, b], frame);
  const current = Math.min(max, Math.max(0, sample));
  return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>同座比较</summary>
    <label>座位<select value={a} onChange={e => setFirst(e.target.value)}>{options}</select></label>
    <label>对照<select value={b} onChange={e => setSecond(e.target.value)}>{options.filter(row => row.key !== a)}</select></label>
    <label>出场帧<input type="number" min={0} max={max} value={current} onChange={e => setSample(Math.trunc(+e.target.value))} /></label>
    <select aria-label="对照关键帧" value={keys.has(current) ? current : ''} onChange={e => setSample(+e.target.value)}>
      <option value="" disabled>自选正侧面或转身帧</option>{[...keys].filter(n => n <= max).map(n =>
        <option key={n} value={n}>{n === frame ? '指定帧' : n === 0 ? '首帧' : '动作帧'} · {n}</option>)}
    </select>
    {open && <Compare key={JSON.stringify([a, b, current])} project={project} shot={shot} frame={current} a={a} b={b} />}
  </details>;
}

function Compare({ project, shot, frame, a, b }: Props & { a: string; b: string }) {
  const time = frameTimeMs(frame, project.fps);
  const evaluated = useMemo(() => evaluateExportShotAtTime(project, shot, time), [project, shot, time]);
  const imagePlan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [project, shot, evaluated]);
  const assets = useProductPreviewImages(editorProjectStore.getEditingSnapshot()!.projectRoot, project, imagePlan);
  const camera = useMemo(() => prepareShotCamera(project, shot, 'static')(time), [project, shot, time]);
  const trials = useMemo(() => {
    const seat = evaluated.layers.find(layer => layer.id === a);
    const other = evaluated.layers.find(layer => layer.id === b);
    if (!seat || !other) return [];
    const pos = { x: seat.x, y: seat.y, scaleX: seat.scaleX, scaleY: seat.scaleY, parentSpace: seat.parentSpace,
      effectiveCameraSpace: seat.effectiveCameraSpace, effectiveDepth: seat.effectiveDepth, zIndex: seat.zIndex };
    const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(other));
    if (!inverse) return [];
    const move = multiplyAffineMatrices(evaluatedLayerWorldMatrix({ ...other, ...pos }), inverse);
    const family = (id: string) => {
      const ids = new Set([id]);
      for (const parent of ids) for (const row of shot.layers) {
        if (resolveLayerParentBindingAtTime(row, time).parentLayerId === parent) ids.add(row.id);
      }
      return evaluated.layers.filter(row => ids.has(row.id));
    };
    const original = family(a), donor = family(b);
    const alternate = donor.map((row, i) => row.id === b ? { ...other, ...pos } : { ...row,
      parentSpace: row.parentSpace && multiplyAffineMatrices(move, row.parentSpace),
      zIndex: (original[i] ?? original.at(-1)!).zIndex, effectiveDepth: seat.effectiveDepth });
    const background = evaluated.layers.filter(row => !original.includes(row) && !donor.includes(row));
    return [original, alternate, [...background, ...original], [...background, ...alternate]]
      .map(layers => ({ ...evaluated, layers: layers.sort((l, r) => l.zIndex - r.zIndex) }));
  }, [evaluated, a, b, shot, time]);
  const buffers = useRef(new Map<number, Uint8ClampedArray>());
  const [status, setStatus] = useState('正在对照…');
  const failed = useCallback(() => setStatus('素材未完整显示，换帧再试。'), []);
  const callbacks = useMemo(() => trials.map((_, index) => (stage: Konva.Stage) => {
    try {
      const canvas = stage.toCanvas({ pixelRatio: Math.min(1, 640 / project.width) });
      const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      const data = buffers.current;
      data.set(index, pixels);
      if (data.size !== 4) return;
      const { visible, obscured, bothOnScreen } = crowdVisibility(data.get(0)!, data.get(1)!, data.get(2)!, data.get(3)!);
      setStatus(!bothOnScreen ? '有候选未出画' : !visible && !obscured ? '这一格未见区别' :
        '预览差异 · 可见 ' + visible + ' 像素 · 遮挡或融入背景 ' + obscured);
    } catch { failed(); }
  }), [trials, project.width, failed]);
  if (assets.status === 'error' || assets.status === 'degraded' || !trials.length) return <p>此格无法核对</p>;
  if (assets.status !== 'ready') return <p>载入中…</p>;
  return <>
    {trials.map((trial, index) => <div key={index} style={{ position: 'relative', aspectRatio: project.width / project.height,
      width: '100%', ...(index < 2 ? { position: 'absolute', visibility: 'hidden' } as const : {}) }}>
      <CanvasStage project={project} evaluatedShot={trial} assetUrls={assets.urls} caption={null} showStageLabel={false}
        camera={camera} onError={failed} onImageResourceFailure={failed} onReady={callbacks[index]} />
    </div>)}
    <p role="status">{status}</p>
  </>;
}
