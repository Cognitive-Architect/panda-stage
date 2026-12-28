import { useEffect, useRef, useState } from 'react';
import type { Asset } from '../../../domain';
import type { ActionReferenceRegion, ActionReferenceSelection } from '../../../domain/models/actionReference';
import { flaVideoFrameAssetKey, resolveImageSequenceReferenceFrame, resolveVideoReferenceFrame } from '../../../shared/fla-video-clock';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { timelineUiStore } from '../timeline/timelineUiStore';

type Video = Extract<Asset, { kind: 'video' }>;
type Image = Extract<Asset, { kind: 'image' }>;
type PickReferencePoint = (frame: number, point: { x: number; y: number }) => void;

function selectReference(projectRoot: string, selection: ActionReferenceSelection, assets: readonly Asset[]): void {
  const current = editorProjectStore.getSnapshot();
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const hashes = assets.map(asset => asset.sha256);
  if (projectInstanceId === null || current?.projectRoot !== projectRoot ||
    !hashes.every((hash): hash is string => hash !== undefined) || assets.some((asset, i) =>
      current.project.assets.find(candidate => candidate.id === asset.id)?.sha256 !== hashes[i])) return;
  timelineUiStore.setActionReferenceDraft({ projectInstanceId, selection, hashes });
}

export function AssetVideoReference({ asset, projectRoot, range, region, canSelect, onPickPoint, onPickRegion, onSample, onPickNormalizedPoint }: {
  asset: Video; projectRoot: string; range?: readonly [number, number]; region?: ActionReferenceRegion; canSelect?: boolean; onPickPoint?: PickReferencePoint;
  onPickRegion?(region: ActionReferenceRegion): void; onSample?(sampleIndex: number): void; onPickNormalizedPoint?: PickReferencePoint;
}) {
  const [sampleIndex, setSampleIndex] = useState(range?.[0] ?? 0);
  const frame = resolveVideoReferenceFrame(asset.videoTiming, { sampleIndex });
  if (!asset.sha256 || !frame) return <p role="status">当前素材没有可读取的参考帧。</p>;
  return <AssetReferenceFrame projectRoot={projectRoot} assetKey={flaVideoFrameAssetKey(asset.id, sampleIndex)}
    sha={asset.sha256} frame={frame} range={range} onFrame={index => { setSampleIndex(index); onSample?.(index); }} region={region} onPickPoint={onPickPoint}
    onPickRegion={onPickRegion} onPickNormalizedPoint={onPickNormalizedPoint}
    onSelect={canSelect ? region => selectReference(projectRoot,
      { kind: 'video', assetId: asset.id, startMs: frame.sourceTimeMs, sampleIndex: frame.sampleIndex, region }, [asset]) : undefined} />;
}

export function AssetSequenceReference({ assets, projectRoot, readback }: {
  assets: readonly Image[]; projectRoot: string;
  readback?: { fps: number; range: readonly [number, number]; region?: ActionReferenceRegion };
}) {
  const [sampleIndex, setSampleIndex] = useState(readback?.range[0] ?? 0);
  const [fps, setFps] = useState(readback?.fps ?? 24);
  const [open, setOpen] = useState(false);
  const frame = resolveImageSequenceReferenceFrame(assets.length, fps, { sampleIndex });
  const asset = assets[sampleIndex];
  const viewer = asset?.sha256 && frame ? <AssetReferenceFrame projectRoot={projectRoot} assetKey={asset.id}
    sha={asset.sha256} frame={frame} onFrame={setSampleIndex} range={readback?.range} region={readback?.region}
    onSelect={readback ? undefined : region => selectReference(projectRoot, { kind: 'stills', assetIds: assets.map(a => a.id),
      fps, startMs: frame.sourceTimeMs, sampleIndex: frame.sampleIndex, region }, assets)} /> : <p role="status">请选择有源图的图片和有效帧率。</p>;
  if (readback) return viewer;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>按列表顺序查看图片序列</summary>
    <label>帧率 <input type="number" min={1} max={120} value={fps || ''}
      onChange={event => setFps(event.currentTarget.valueAsNumber || 0)} /></label>
    {open && viewer}
  </details>;
}

export function AssetReferenceRegionPicker({ asset, projectRoot, region, onPickRegion, onPickPixel, protectedRegions, pickedPixel }: {
  asset: Image; projectRoot: string; region?: ActionReferenceRegion; onPickRegion?(region: ActionReferenceRegion): void;
  onPickPixel?(point: { x: number; y: number }): void; protectedRegions?: readonly ActionReferenceRegion[]; pickedPixel?: { x: number; y: number };
}) {
  return asset.sha256 ? <AssetReferenceFrame projectRoot={projectRoot} assetKey={asset.id} sha={asset.sha256}
    frame={{ sampleIndex: 0, frameCount: 1, sourceTimeMs: 0 }} onFrame={() => {}} still region={region} onPickRegion={onPickRegion}
    protectedRegions={protectedRegions} pickedPoint={pickedPixel ? { x: (pickedPixel.x + .5) / asset.width, y: (pickedPixel.y + .5) / asset.height } : undefined}
    onPickNormalizedPoint={onPickPixel ? (_frame, point) => onPickPixel({ x: Math.min(asset.width - 1, Math.floor(point.x * asset.width)),
      y: Math.min(asset.height - 1, Math.floor(point.y * asset.height)) }) : undefined} />
    : <p role="status">当前原图没有可核对的文件版本。</p>;
}

function AssetReferenceFrame({ projectRoot, assetKey, sha, frame, onFrame, range, region, onSelect, onPickPoint, onPickRegion, onPickNormalizedPoint, still, protectedRegions, pickedPoint }: {
  projectRoot: string; assetKey: string; sha: string;
  frame: { sampleIndex: number; frameCount: number; sourceTimeMs: number }; onFrame(index: number): void;
  range?: readonly [number, number]; region?: ActionReferenceRegion; onSelect?(region?: ActionReferenceRegion): void; onPickPoint?: PickReferencePoint;
  onPickRegion?(region: ActionReferenceRegion): void; onPickNormalizedPoint?: PickReferencePoint; still?: boolean;
  protectedRegions?: readonly ActionReferenceRegion[]; pickedPoint?: { x: number; y: number };
}) {
  const key = JSON.stringify([projectRoot, assetKey, sha]);
  const [image, setImage] = useState<{ key: string; url: string } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [drawn, setDrawn] = useState<{ key: string; region: ActionReferenceRegion } | null>(null);
  const start = useRef<{ key: string; pointerId: number; x: number; y: number } | null>(null);
  const selected = region ?? (drawn?.key === key ? drawn.region : undefined);
  const point = (element: HTMLImageElement, clientX: number, clientY: number) => {
    const box = element.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return { x: clamp((clientX - box.left) / box.width), y: clamp((clientY - box.top) / box.height) };
  };
  useEffect(() => {
    let current = true;
    let url: string | undefined;
    void window.pandaStage.assets.readCanvasImage({ projectRoot, assetId: assetKey, sha256: sha }).then(result => {
      if (!current) return;
      if (!result.ok) { setFailedKey(key); return; }
      url = URL.createObjectURL(new Blob([new Uint8Array(result.bytes)], { type: result.mimeType }));
      setFailedKey(null);
      setImage({ key, url });
    }, () => { if (current) setFailedKey(key); });
    return () => { current = false; if (url) URL.revokeObjectURL(url); };
  }, [key, assetKey, projectRoot, sha]);
  return <div data-testid="asset-reference-frame">
    {image?.key === key && failedKey !== key ? <div style={{ position: 'relative', display: 'inline-block', maxWidth: '100%' }}>
      <img src={image.url} alt="参考原帧" draggable={false} style={{ display: 'block', maxWidth: '100%', maxHeight: 250 }}
        onClick={event => {
          if (!onPickPoint && !onPickNormalizedPoint) return;
          const uv = point(event.currentTarget, event.clientX, event.clientY);
          onPickNormalizedPoint?.(frame.sampleIndex, uv);
          onPickPoint?.(frame.sampleIndex, { x: uv.x * (event.currentTarget.naturalWidth - 1), y: uv.y * (event.currentTarget.naturalHeight - 1) });
        }}
        onPointerDown={event => {
          if ((!onSelect && !onPickRegion) || event.button !== 0) return;
          start.current = { key, pointerId: event.pointerId, ...point(event.currentTarget, event.clientX, event.clientY) };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerCancel={() => { start.current = null; }}
        onPointerUp={event => {
          const first = start.current;
          start.current = null;
          if (!first || first.key !== key || first.pointerId !== event.pointerId) return;
          const last = point(event.currentTarget, event.clientX, event.clientY);
          const width = Math.abs(last.x - first.x), height = Math.abs(last.y - first.y);
          if (width > 0.01 && height > 0.01) {
            const region = { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), width, height };
            setDrawn({ key, region });
            onPickRegion?.(region);
          }
        }} />
      {selected && <div aria-hidden="true" style={{ position: 'absolute', pointerEvents: 'none',
        border: '1px solid var(--ui-color-focus-ring)', left: `${selected.x * 100}%`, top: `${selected.y * 100}%`,
        width: `${selected.width * 100}%`, height: `${selected.height * 100}%` }} />}
      {protectedRegions?.map((row,index)=><div key={index} aria-hidden="true" style={{ position: 'absolute', pointerEvents: 'none',
        border: '1px dashed var(--ui-color-focus-ring)', left: `${row.x*100}%`, top: `${row.y*100}%`, width: `${row.width*100}%`, height: `${row.height*100}%` }} />)}
      {pickedPoint && <div aria-hidden="true" style={{position:'absolute',pointerEvents:'none',width:8,height:8,border:'2px solid var(--ui-color-focus-ring)',
        borderRadius:'50%',transform:'translate(-50%, -50%)',left:`${pickedPoint.x*100}%`,top:`${pickedPoint.y*100}%`}} />}
    </div> : null}
    {failedKey === key ? <p role="status">当前参考帧无法读取。</p> : null}
    {!still && <><label>参考原帧 <input type="range" min={range?.[0] ?? 0} max={range?.[1] ?? frame.frameCount - 1}
      value={frame.sampleIndex} onChange={event => onFrame(event.currentTarget.valueAsNumber)} /></label>
    <output>第 {frame.sampleIndex + 1} 帧 · {(frame.sourceTimeMs / 1000).toFixed(3)} 秒</output></>}
    {onSelect && <button type="button" disabled={image?.key !== key || failedKey === key}
      onClick={() => onSelect(selected)}>{selected ? '将框选区域用作参考' : '用此帧作动作参考'}</button>}
  </div>;
}
