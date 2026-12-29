import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, Pause, Play, Video } from 'lucide-react';
import { TrialContactInspector } from './TrialContactInspector';
import { lastTrialFrame, performanceCheckpoints } from '../../../domain/scene/performanceReview';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import { prepareShotCamera } from '../../../domain/shot-camera';
import { Button, IconButton } from '../../ui';
import type { Project, Shot } from '../../../domain';
import { evaluateExportShotAtTime } from '../../../export-renderer/evaluateExportShotAtTime';
import type { PlannedPerformanceRow } from '../../../domain/scene/scriptPerformancePlanner';
import { CanvasStage } from '../../stage/CanvasStage';
import { buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import type { CameraView } from '../../../domain/camera-projection';
import { TrialRegionInspector } from './TrialRegionInspector';

function GenesisTrialFrame({ project, shot, root, trial, timeMs, actualCamera, frame, seek, pickLayer }: {
  project: Project; shot: Shot; root: string; trial: { camera: CameraView }; timeMs: number; actualCamera: boolean; frame: number; seek(frame: number): void; pickLayer?(id: string): void;
}) {
  const evaluated = useMemo(() => evaluateExportShotAtTime(project, shot, timeMs), [project, shot, timeMs]);
  const camera = useMemo(() => prepareShotCamera(project, shot, 'static'), [project, shot]);
  const imagePlan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [project, shot, evaluated]);
  const assets = useProductPreviewImages(root, project, imagePlan);
  const [failed, setFailed] = useState<number>();
  return <>
    <TrialRegionInspector key={String(actualCamera)} project={project} shot={shot} root={root}
      frame={frame} seek={seek} pickLayer={pickLayer} camera={actualCamera ? undefined : trial.camera}>
    {failed === timeMs || assets.status === 'error' || assets.status === 'degraded' ? <p role="alert">当前帧素材未完整显示</p>
      : assets.status !== 'ready' ? <p role="status">读取本次候选画面素材中</p>
        : <CanvasStage project={project} evaluatedShot={evaluated} camera={actualCamera ? camera(timeMs) : trial.camera} assetUrls={assets.urls}
          caption={null} onError={() => setFailed(timeMs)} onImageResourceFailure={() => setFailed(timeMs)} />}
    </TrialRegionInspector>
    {evaluated.layers.map(layer => {
      const f = layer.animationFrame;
      if (!f) return null;
      const animation = project.animations?.find(row => row.id === f.animationId);
      const index = animation?.frames[f.frameOrdinal]?.sourceFrameIndex;
      if (!animation || index === undefined) return null;
      const ref = animation.source;
      return <span key={layer.id} title={ref.basename + ' · ' + ref.targetName}>
        {('motionOccurrence' in ref && ref.motionOccurrence?.layerName) || ref.targetName} · 源帧 {index + 1}</span>;
    })}
  </>;
}

export type TrialLane = {
  project: Project; shot: Shot; next?: Shot; trial: { camera: CameraView };
  performances: readonly PlannedPerformanceRow[];
};
export function GenesisTrialPlayback({ a, b, root, onJoin, pickLayer, useShotCamera = false, initialFrame = 0 }: {
  a: TrialLane; b: TrialLane; root: string; initialFrame?: number; useShotCamera?: boolean; onJoin?(frame: number): void; pickLayer?(id: string): void;
}) {
  const fps = a.project.fps;
  const end = lastTrialFrame(Math.max(a.shot.durationMs, b.shot.durationMs), fps);
  const [frame, setFrame] = useState(Math.min(end, initialFrame));
  const [playingFrom, setPlayingFrom] = useState<number>();
  const [actualCamera, setActualCamera] = useState(useShotCamera);
  const [acrossCut, setAcrossCut] = useState(false);
  const hasNext = Boolean(a.next || b.next);
  const last = acrossCut ? lastTrialFrame(Math.max(a.next?.durationMs ?? 0, b.next?.durationMs ?? 0), fps) : end;
  const changeSide = () => {
    setPlayingFrom(undefined);
    setFrame(acrossCut ? end : 0);
    setAcrossCut(!acrossCut);
  };
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  function resize(wide: boolean) {
    const node = dialog.current;
    if (!node) return;
    node.close();
    if (wide) node.showModal();
    else node.show();
    setExpanded(wide);
  }
  const cues = useMemo(() => [a, b].flatMap((lane, i) => {
    const shot = acrossCut ? lane.next : lane.shot;
    return shot ? performanceCheckpoints(shot, fps, acrossCut ? [] : lane.performances).map(row => ({
      ...row, side: i ? 'B' : 'A', names: row.layers.map(id => shot.layers.find(s => s.id === id)?.name).filter(Boolean),
    })) : [];
  }).sort((l, r) => l.frame - r.frame), [a, b, fps, acrossCut]);
  const issue = cues.find(c => c.issues.length);
  const seek = (f: number) => { setPlayingFrom(undefined); setFrame(Math.min(last, Math.max(0, f))); };
  useEffect(() => {
    if (playingFrom === undefined) return;
    let token: number;
    const anchor = performance.now();
    const tick = (now: number) => {
      const next = playingFrom + Math.floor(Math.max(0, now - anchor) * fps / 1000);
      setFrame(Math.min(last, next));
      if (next >= last) setPlayingFrom(undefined);
      else token = requestAnimationFrame(tick);
    };
    token = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(token);
  }, [playingFrom, last, fps]);
  const timeMs = frameTimeMs(frame, fps);
  const playing = playingFrom !== undefined;
  return <dialog ref={dialog} open className="genesis-trial" aria-label="双方案试摆"
    onCancel={event => { event.preventDefault(); if (expanded) resize(false); }}>
    <div className="genesis-trial-controls">
      <IconButton aria-label={expanded ? '收起对照' : '放大对照'} title={expanded ? '收起对照' : '放大对照'}
        icon={expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />} variant="secondary" onClick={() => resize(!expanded)} />
      <IconButton aria-label="对照上一帧" title="上一帧" icon={<ChevronLeft size={16} />} variant="secondary"
        disabled={!frame && !acrossCut} onClick={() => frame ? seek(frame - 1) : changeSide()} />
      <IconButton aria-label={playing ? '暂停对照' : '同步试播'} title={playing ? '暂停' : '同步试播'}
        icon={playing ? <Pause size={16} /> : <Play size={16} />} variant="secondary" onClick={() => {
          const start = frame === last ? 0 : frame;
          seek(start);
          if (!playing) setPlayingFrom(start);
        }} />
      <IconButton aria-label="对照下一帧" title="下一帧" icon={<ChevronRight size={16} />} variant="secondary"
        disabled={frame >= last && (acrossCut || !hasNext)} onClick={() => frame < last ? seek(frame + 1) : changeSide()} />
      <input aria-label="双方案播放帧" type="range" min={0} max={last} value={frame} onChange={e => seek(e.currentTarget.valueAsNumber)} />
      <output>{acrossCut && '下镜 · '}{frame + 1 + ' / ' + (last + 1)}</output>
      <IconButton aria-label="按原运镜" aria-pressed={actualCamera} title="按原运镜" icon={<Video size={16} />}
        variant={actualCamera ? 'primary' : 'secondary'} onClick={() => setActualCamera(!actualCamera)} />
      <select aria-label="跳到表演节点" value="" onChange={e => seek(Number(e.currentTarget.value))}>
        <option value="" disabled>表演节点</option>
        {cues.map(row => <option key={row.side + row.frame} value={row.frame}>{row.side} · {row.frame + 1} · {row.labels.join(' / ')} {row.names.join('、')}</option>)}
      </select>
      {issue && <Button variant="secondary" title={issue.issues.join('、')} onClick={() => seek(issue.frame)}>首个问题 · {issue.frame + 1}</Button>}
      {onJoin && !acrossCut && frame > 0 && timeMs < a.shot.durationMs &&
        <Button variant="secondary" onClick={() => onJoin(frame)}>修 A 接缝</Button>}
      {hasNext && <Button variant="secondary" onClick={changeSide}>{acrossCut ? '切前' : '下镜首帧'}</Button>}
    </div>
    <div className="genesis-plan-trial-grid" aria-label="固定机位开场试摆">
      {[a,b].map((lane, index) => {
        const label = index ? '试摆 B' : '试摆 A';
        const source = acrossCut ? lane.next : lane.shot;
        const shot = source && timeMs < source.durationMs ? source : undefined;
        const current = cues.find(c => c.side === (index ? 'B' : 'A') && c.frame === frame);
        return <section key={label} aria-label={label}>
          <strong>{label}</strong>
          {shot ? <GenesisTrialFrame key={shot.id} {...lane} shot={shot} root={root} timeMs={timeMs} actualCamera={actualCamera} frame={frame} seek={seek}
            pickLayer={!index && !acrossCut ? pickLayer : undefined} /> :
            <p>{source ? '本段已结束' : '无下镜'}</p>}
          {current && <div>{current.labels.join(' · ')} {current.names.join('、')} {current.issues.join('、')}</div>}
          {[lane.shot, lane.next].map(part => part && <div key={part.id} hidden={shot !== part}>
            <TrialContactInspector project={lane.project} shot={part} frame={frame} label={label} seek={seek} />
          </div>)}
        </section>;
      })}
    </div>
  </dialog>;
}
