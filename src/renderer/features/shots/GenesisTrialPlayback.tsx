import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, Pause, Play, Video } from 'lucide-react';
import { contactRun, performanceCheckpoints } from '../../../domain/scene/performanceReview';
import { exportFrameIndexAtOrAfter, frameTimeMs } from '../../../domain/timeline/frame-grid';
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

function GenesisTrialFrame({ project, shot, root, trial, timeMs, actualCamera, frame, seek }: {
  project: Project; shot: Shot; root: string; trial: { camera: CameraView }; timeMs: number; actualCamera: boolean; frame: number; seek(frame: number): void;
}) {
  const evaluated = useMemo(() => evaluateExportShotAtTime(project, shot, timeMs), [project, shot, timeMs]);
  const camera = useMemo(() => prepareShotCamera(project, shot, 'static'), [project, shot]);
  const imagePlan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [project, shot, evaluated]);
  const assets = useProductPreviewImages(root, project, imagePlan);
  const [failed, setFailed] = useState<number>();
  return <>
    <TrialRegionInspector key={String(actualCamera)} project={project} shot={shot} root={root}
      frame={frame} seek={seek} camera={actualCamera ? undefined : trial.camera}>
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
type Hold = { hand: number; prop: number; first: number; last: number };
function HoldInspector({ lane, frame, label, seek }: {
  lane: TrialLane; frame: number; label: string; seek(frame: number): void;
}) {
  const { project, shot } = lane;
  const marks = useMemo(() => shot.layers.flatMap(layer => (layer.contactMarks ?? []).filter(m => m.kind === 'grip')
    .map(mark => ({ label: layer.name + ' · ' + mark.name, layerId: layer.id, markId: mark.id }))), [shot]);
  const [hold, setHold] = useState<Hold>({ hand: 0, prop: 1, first: 0, last: 0 });
  const [checked, setChecked] = useState<Hold>();
  const run = useMemo(() => {
    if (!checked || checked !== hold || !marks[hold.hand] || !marks[hold.prop]) return [];
    return contactRun(project, shot, { ...hold, hand: marks[hold.hand]!, prop: marks[hold.prop]! });
  }, [hold, checked, project, shot, marks]);
  if (marks.length < 2) return null;
  const firstProblem = run.find(r => r.status === 'conflict');
  const current = run.find(r => r.frame === frame);
  const hand = marks[hold.hand], prop = marks[hold.prop];
  const set = (values: Partial<Hold>) => { setHold({ ...hold, ...values }); setChecked(undefined); };
  return <details>
    <summary>核对握持</summary>
    <div className="genesis-trial-controls">
      {(['hand', 'prop'] as const).map(key => <select key={key} value={hold[key]} aria-label={label + (key === 'hand' ? '手部' : '道具')}
        onChange={e => set({ [key]: Number(e.currentTarget.value) })}>
        {marks.map((m, i) => <option key={i} value={i}>{m.label}</option>)}
      </select>)}
      <Button variant="secondary" onClick={() => set({ first: frame, last: Math.max(frame, hold.last) })}>起 {hold.first + 1}</Button>
      <Button variant="secondary" onClick={() => set({ last: frame, first: Math.min(hold.first, frame) })}>止 {hold.last + 1}</Button>
      <Button variant="secondary" disabled={!hand || !prop || hand.layerId === prop.layerId} onClick={() => setChecked(hold)}>检查握点</Button>
      {firstProblem && <Button onClick={() => seek(firstProblem.frame)}>{firstProblem.reason === 'wrong-owner' ? '错握' : '脱手'} · {firstProblem.frame + 1}</Button>}
    </div>
    {current && <output>{current.status === 'confirmed' ? '握点吻合' : current.status === 'unobserved' ? '未查' :
      current.reason === 'wrong-owner' ? '检查挂接对象' : '调整手或握点'}
      {current.gap !== undefined && ' · ' + current.gap.toFixed(1) + ' px'}
      {current.handSpeed !== undefined && current.propSpeed !== undefined &&
        ' · 手 ' + Math.round(current.handSpeed) + ' / 物 ' + Math.round(current.propSpeed) + ' px/s'}</output>}
  </details>;
}

export function GenesisTrialPlayback({ a, b, root }: { a: TrialLane; b: TrialLane; root: string }) {
  const fps = a.project.fps;
  const last = exportFrameIndexAtOrAfter(Math.max(a.shot.durationMs, b.shot.durationMs), fps) - 1;
  const [frame, setFrame] = useState(0);
  const [playingFrom, setPlayingFrom] = useState<number>();
  const [actualCamera, setActualCamera] = useState(false);
  const [acrossCut, setAcrossCut] = useState(false);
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
  const cues = useMemo(() => [a, b].flatMap(({ shot, performances }, i) =>
    performanceCheckpoints(shot, fps, performances).map(row => ({ ...row, side: i ? 'B' : 'A',
      names: row.layers.map(id => shot.layers.find(s => s.id === id)?.name).filter(Boolean) })))
    .sort((l, r) => l.frame - r.frame), [a, b, fps]);
  const issue = cues.find(c => c.issues.length);
  const seek = (f: number) => { setPlayingFrom(undefined); setAcrossCut(false); setFrame(Math.min(last, Math.max(0, f))); };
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
        disabled={!frame && !acrossCut} onClick={() => seek(acrossCut ? last : frame - 1)} />
      <IconButton aria-label={playing ? '暂停对照' : '同步试播'} title={playing ? '暂停' : '同步试播'}
        icon={playing ? <Pause size={16} /> : <Play size={16} />} variant="secondary" onClick={() => {
          const start = frame === last || acrossCut ? 0 : frame;
          seek(start);
          if (!playing) setPlayingFrom(start);
        }} />
      <IconButton aria-label="对照下一帧" title="下一帧" icon={<ChevronRight size={16} />} variant="secondary"
        disabled={frame >= last || acrossCut} onClick={() => seek(frame + 1)} />
      <input aria-label="双方案播放帧" type="range" min={0} max={last} value={frame} onChange={e => seek(e.currentTarget.valueAsNumber)} />
      <output>{acrossCut ? '下镜' : frame + 1 + ' / ' + (last + 1)}</output>
      <IconButton aria-label="按原运镜" aria-pressed={actualCamera} title="按原运镜" icon={<Video size={16} />}
        variant={actualCamera ? 'primary' : 'secondary'} onClick={() => setActualCamera(!actualCamera)} />
      <select aria-label="跳到表演节点" value="" onChange={e => seek(Number(e.currentTarget.value))}>
        <option value="" disabled>表演节点</option>
        {cues.map(row => <option key={row.side + row.frame} value={row.frame}>{row.side} · {row.frame + 1} · {row.labels.join(' / ')} {row.names.join('、')}</option>)}
      </select>
      {issue && <Button variant="secondary" title={issue.issues.join('、')} onClick={() => seek(issue.frame)}>首个问题 · {issue.frame + 1}</Button>}
      {(a.next || b.next) && <Button variant="secondary" onClick={() => {
        setPlayingFrom(undefined); setFrame(last); setAcrossCut(!acrossCut);
      }}>{acrossCut ? '切前' : '下镜首帧'}</Button>}
    </div>
    <div className="genesis-plan-trial-grid" aria-label="固定机位开场试摆">
      {[a,b].map((lane, index) => {
        const label = index ? '试摆 B' : '试摆 A';
        const shot = acrossCut ? lane.next : timeMs < lane.shot.durationMs ? lane.shot : undefined;
        const current = cues.find(c => c.side === (index ? 'B' : 'A') && c.frame === frame);
        return <section key={label} aria-label={label}>
          <strong>{label}</strong>
          {shot ? <GenesisTrialFrame key={shot.id} {...lane} shot={shot} root={root} timeMs={acrossCut ? 0 : timeMs} actualCamera={actualCamera} frame={acrossCut ? 0 : frame} seek={acrossCut ? () => {} : seek} /> :
            <p>{acrossCut ? '无下镜' : '本段已结束'}</p>}
          {!acrossCut && current && <div>{current.labels.join(' · ')} {current.names.join('、')} {current.issues.join('、')}</div>}
          {!acrossCut && <HoldInspector lane={lane} frame={frame} label={label} seek={seek} />}
        </section>;
      })}
    </div>
  </dialog>;
}
