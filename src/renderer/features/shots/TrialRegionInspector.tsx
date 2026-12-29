import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { Project, Shot } from '../../../domain';
import type { CameraView } from '../../../domain/camera-projection';
import { evaluateShotAtTime } from '../../../domain/evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../../../domain/selectors/visualParts';
import { inspectRegionOcclusion, type RegionOcclusionCheckReport, type StageRect } from '../../../domain/services/RegionOcclusionCheckService';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import { readOcclusionBounds } from '../../shell/regionOcclusionSource';
import { Button } from '../../ui';
import { resolveStagePickStack } from '../../../domain/services/StagePickService';

type Props = {
  project: Project; shot: Shot; root: string; frame: number; camera?: CameraView;
  seek(frame: number): void; children: ReactNode;
  pickLayer?(id: string): void;
};

export function TrialRegionInspector({ project, shot, frame, camera, root, seek, children, pickLayer }: Props) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(shot.layers.find(layer => layer.source.kind === 'character')?.id ?? '');
  const [front, setFront] = useState(shot.layers.find(layer => layer.id !== subject && layer.id !== shot.backgroundLayerId)?.id ?? '');
  const [area, setArea] = useState('眼睛');
  const drag = useRef<{ x: number; y: number } | undefined>(undefined);
  const [box, setBox] = useState<StageRect>();
  const [intentional, setIntentional] = useState(false);
  const [report, setReport] = useState<RegionOcclusionCheckReport>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const serial = useRef(0);
  const reset = () => { serial.current++; setReport(undefined); setIntentional(false); setError(false); setBusy(false); };
  const position = (e: PointerEvent<SVGSVGElement>) => {
    const matrix = e.currentTarget.getScreenCTM();
    if (!matrix) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    return { x: Math.max(0, Math.min(project.width, p.x)), y: Math.max(0, Math.min(project.height, p.y)) };
  };
  const update = (e: PointerEvent<SVGSVGElement>) => {
    const p = position(e), a = drag.current;
    if (!p || !a) return;
    setBox({ x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), width: Math.abs(a.x - p.x), height: Math.abs(a.y - p.y) });
  };
  const check = async () => {
    if (!box || !front || front === subject) return;
    const ticket = ++serial.current;
    setBusy(true); setError(false);
    seek(frame);
    try {
      const firstFrame = Math.max(0, frame - 1);
      const lastFrame = frameTimeMs(frame + 1, project.fps) < shot.durationMs ? frame + 1 : frame;
      const ids = new Set<string>();
      for (let i = firstFrame; i <= lastFrame; i++) {
        const ms = frameTimeMs(i, project.fps);
        const layer = evaluateShotAtTime(shot, ms, project).layers.find(row => row.id === front);
        if (!layer) continue;
        for (const part of resolveLayerVisualParts(project, shot, layer, ms, undefined, { omitTemporalEffects: true }).parts)
          if (part.visible !== false && part.assetId) ids.add(part.assetId);
      }
      const alpha: Record<string, ImageData> = {};
      const { bounds, unavailable } = await readOcclusionBounds(project, root, ids, window.pandaStage.assets, alpha);
      if (ticket !== serial.current) return;
      setReport(inspectRegionOcclusion(project, { shotId: shot.id, occluderLayerId: front, subjectLayerId: subject || undefined,
        eyeRegion: box, firstFrame, lastFrame, opaqueBoundsByAssetId: bounds }, unavailable, 'static', { camera, alpha }));
      setIntentional(false);
    } catch { if (ticket === serial.current) { setReport(undefined); setError(true); } }
    finally { if (ticket === serial.current) setBusy(false); }
  };
  const first = report?.suspiciousFrames[0];
  const unknown = report?.unverifiedRanges[0];
  return <>
    <div className="genesis-trial-picture">
      {children}
      {pickLayer && !open && <svg viewBox={'0 0 ' + project.width + ' ' + project.height} aria-label="点选重选对象"
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary) return;
          const point = position(event);
          if (!point) return;
          seek(frame);
          try {
            const stack = resolveStagePickStack({ project, shotId: shot.id, timeMs: frameTimeMs(frame, project.fps),
              point, auditionCamera: camera, includeBackground: true });
            pickLayer(stack.items[0]?.layerId ?? '');
          } catch { pickLayer(''); }
        }} />}
      {open && <svg viewBox={'0 0 ' + project.width + ' ' + project.height} aria-label={'框选' + area}
        onPointerDown={e => {
          if (e.button !== 0 || !e.isPrimary) return;
          seek(frame); reset(); setBox(undefined);
          drag.current = position(e);
          e.currentTarget.setPointerCapture(e.pointerId);
        }} onPointerMove={update} onPointerUp={e => { update(e); drag.current = undefined; }}
        onPointerCancel={() => { drag.current = undefined; setBox(undefined); }}>
        {box && <rect {...box} stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" fill="none" />}
      </svg>}
    </div>
    {shot.layers.length > 0 && <details onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>圈选检查遮挡</summary>
      <div className="genesis-trial-controls">
        <select aria-label="圈选部位" value={area} onChange={e => { reset(); setArea(e.currentTarget.value); }}>
          {['眼睛','脸','手','道具','门槛','出入口','地标'].map(text => <option key={text}>{text}</option>)}
        </select>
        <select aria-label="被挡对象" value={subject} onChange={e => { reset(); setSubject(e.currentTarget.value); }}>
          <option value="">画面区域</option>
          {shot.layers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
        </select>
        <select aria-label="遮挡物" value={front} onChange={e => { reset(); setFront(e.currentTarget.value); }}>
          <option value="">遮挡物</option>
          {shot.layers.map(layer => <option key={layer.id} disabled={subject === layer.id} value={layer.id}>{layer.name}</option>)}
        </select>
        <Button variant="secondary" disabled={busy || !box?.width || !box.height || !front || front === subject}
          onClick={() => void check()}>检查前后帧</Button>
        {first && <Button variant="secondary" onClick={() => seek(first.frame)}>
          {intentional ? '保留' : area === '脸' || area === '眼睛' ? '表情可能被挡 · 试换机位' : area + '可能被挡'} · {first.frame + 1}
        </Button>}
        {first && <label><input type="checkbox" checked={intentional} onChange={e => setIntentional(e.target.checked)} />本次有意遮挡</label>}
        {unknown && <Button variant="secondary" title={unknown.reason} onClick={() => seek(unknown.firstFrame)}>未查 · {unknown.firstFrame + 1}</Button>}
      </div>
      {report?.status === 'clear' && <output>第 {report.firstFrame + 1}–{report.lastFrame + 1} 帧未见遮挡</output>}
      {error && <p role="alert">画面未能核对，请逐帧复看。</p>}
    </details>}
  </>;
}
