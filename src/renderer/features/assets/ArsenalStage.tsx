import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw, Square, X } from 'lucide-react';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { evaluateExportShotAtTime } from '../../../export-renderer/evaluateExportShotAtTime';
import { CanvasStage } from '../../stage/CanvasStage';
import { buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import type { Shot } from '../../../domain';
import type { TrialDestination } from './arsenalDrag';
import { formatTimecode } from '../timeline/timeGeometry';
import type { FlaLibraryClip } from '../../../shared/fla-library-api';
import { ArsenalFrameClip, clipIssue } from './ArsenalFrameClip';
import type { CameraView } from '../../../domain/camera-projection';
import { calculateViewportTransform, type Point } from '../../../domain/geometry/viewportTransform';
import { Button, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import type { Invoke } from './FlaPictureGrid';
import { useArsenalRehearsal, type StagePreview } from './useArsenalRehearsal';
import { fittedTrial, trialFrameBox, stagePoint, type StageSize, type TrialBox } from './arsenalStaging';
import './arsenal-stage.css';

export type ShotTrial = {
  png: string; shotId: string; name: string; camera?: CameraView; start?: Point;
};

function TrackBackdrop({ snapshot, shot, timeMs }: { snapshot: EditorProjectSnapshot; shot: Shot; timeMs: number }) {
  const { project, projectRoot } = snapshot;
  const evaluated = useMemo(() => evaluateExportShotAtTime(project, shot, timeMs), [project, shot, timeMs]);
  const imagePlan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [project, shot, evaluated]);
  const assets = useProductPreviewImages(projectRoot, project, imagePlan);
  const [failed, setFailed] = useState<number>();
  if (failed === timeMs || assets.status === 'error' || assets.status === 'degraded') return <p role="alert">当前帧素材未完整显示</p>;
  if (assets.status !== 'ready') return null;
  return <CanvasStage project={project} evaluatedShot={evaluated} assetUrls={assets.urls} caption={null}
    onError={() => setFailed(timeMs)} onImageResourceFailure={() => setFailed(timeMs)} />;
}

type Mode = StagePreview['modes'][number];
export function ArsenalStage({ shot, snapshot, size, label, fullscreen, busy, locked, message, modeOptions, onPlace, onClose, onStep,
  invoke, preview, onSeek, mode, onMode, range, onRange, destination, incompatible = false }: {
  range?: FlaLibraryClip; onRange(value?: FlaLibraryClip): void;
  snapshot?: EditorProjectSnapshot; shot: ShotTrial; size: StageSize; label: string; invoke: Invoke; preview?: StagePreview; fullscreen?: boolean;
  busy: boolean; locked: boolean; message?: string; modeOptions: ReactNode; destination?: TrialDestination; incompatible?: boolean;
  onSeek(index: number): void; mode: Mode; onMode(mode: Mode): void;
  onPlace(box: TrialBox): void; onClose?(): void; onStep(delta: number): void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const offset = useRef<(Point & { pointer: number }) | null>(null);
  const [canvas, setCanvas] = useState<StageSize>();
  const center = { x: size.width / 2, y: size.height / 2 };
  const [position, setPosition] = useState(shot.start ?? center);
  const part = destination?.kind === 'part' ? destination : undefined;
  const prop = destination?.kind === 'canvas' ? destination.prop : undefined;
  const basis = part?.fit ?? prop?.fit ?? size;
  const [percent, setPercent] = useState(part || prop ? 100 : 65);
  const [original, setOriginal] = useState(false);
  const fit = { width: basis.width * percent / 100, height: basis.height * percent / 100 };
  const [extent, setExtent] = useState<StageSize>();
  const background = useMemo(() => 'data:image/png;base64,' + shot.png, [shot.png]);
  const sequence = mode === 'sequence' && preview?.modes.includes('sequence');
  const invalid = !!sequence && !!clipIssue(range, preview);
  const playback = useArsenalRehearsal(invoke, sequence ? preview : undefined, sequence ? range : undefined);
  const { clip, frame: sample, pending, playing } = playback;
  const png = sample?.pngBase64 ?? preview?.pngBase64;
  const subject = clip && sample ? trialFrameBox(clip.canvas, sample, { position, fit }, shot.camera?.rotationDeg, shot.camera?.zoom) :
    { ...extent ? fittedTrial(extent, fit, shot.camera?.zoom) : fit, position };
  const count = clip?.frames.length ?? preview?.target.frameCount ?? 0;
  const index = clip ? playback.position : preview?.target.selectedFrameIndex ?? 0;
  const seek = clip ? playback.seek : onSeek;
  const playLabel = pending ? '取消试播' : playing ? '暂停试播' : '试播逐帧动画';
  const timeline = destination?.kind === 'timeline' ? destination : undefined;
  const trackShot = timeline && snapshot?.project.shots.find(item => item.id === shot.shotId);
  const trackTime = timeline && trackShot ? Math.min(trackShot.durationMs - 1, timeline.timeMs + (clip ? Math.round(index * 1000 / clip.fps) : 0)) : 0;
  const operation = part ? (part.autoKey ? '部件换件点' : '替换实例部件') : timeline ? timeline.label ? '同位试演' : '插入片段' : prop ? '道具试装' : '镜头试摆';
  const status = message || playback.message || (incompatible && preview ? '此候选没有适合该目标的采用方式。' : '');
  useLayoutEffect(() => {
    dialog.current?.focus({ preventScroll: true });
    const el = viewport.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const view = calculateViewportTransform({ width: el.clientWidth, height: el.clientHeight }, 'fit',
        { width: size.width, height: size.height });
      setCanvas({ width: view.displayWidth, height: view.displayHeight });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [size.width, size.height]);
  function pointer(event: PointerEvent<HTMLDivElement>) {
    return stagePoint(event.currentTarget.getBoundingClientRect(), size, { x: event.clientX, y: event.clientY });
  }
  function drag(event: PointerEvent<HTMLDivElement>) {
    const origin = offset.current;
    if (origin?.pointer !== event.pointerId || locked || part) return;
    const at = pointer(event);
    setPosition({ x: Math.max(0, Math.min(size.width, at.x - origin.x)),
      y: Math.max(0, Math.min(size.height, at.y - origin.y)) });
  }
  const content = <div className="arsenal-preview arsenal-stage" ref={dialog} role="dialog" aria-modal="true" tabIndex={-1}
    aria-label={operation} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Tab') return trapDialogTabKey(dialog.current, event);
      if (event.key === 'Escape') { event.preventDefault(); onClose?.(); return; }
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        onStep(event.key === 'ArrowLeft' ? -1 : 1);
      }
    }}>
    <div className="arsenal-preview-tools">
      <strong title={shot.name}>{shot.name} · {operation}{(timeline?.label || prop?.label) && ' · ' + (timeline?.label ?? prop?.label)}{timeline ? ` · ${formatTimecode(timeline.timeMs)}` : part ? ` · ${part.label}${part.autoKey ? " · " + formatTimecode(part.timeMs) : ""}` : ""}</strong>
      <IconButton aria-label="上一个候选" title="上一个候选 ←" variant="secondary" disabled={locked}
        icon={<ChevronLeft size={16} />} onClick={() => onStep(-1)} />
      <span className="arsenal-caption" title={label}>{label}</span>
      <IconButton aria-label="下一个候选" title="下一个候选 →" variant="secondary" disabled={locked}
        icon={<ChevronRight size={16} />} onClick={() => onStep(1)} />
      <IconButton aria-label="退出试摆" title="退出试摆 Esc" variant="secondary" icon={<X size={16} />} disabled={!onClose} onClick={onClose} />
    </div>
    <div className="arsenal-viewport" data-bg="dark" ref={viewport}>
      <div className="arsenal-stage-board" style={canvas}
        onPointerDown={event => {
          if (locked || part || event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const at = pointer(event);
          const hit = event.target !== event.currentTarget;
          offset.current = { pointer: event.pointerId, x: hit ? at.x - position.x : 0, y: hit ? at.y - position.y : 0 };
          drag(event);
        }}
        onPointerMove={drag}
        onPointerUp={event => {
          if (event.pointerId !== offset.current?.pointer) return;
          drag(event);
          offset.current = null;
        }}
        onLostPointerCapture={() => { offset.current = null; }}
        onWheel={event => {
          event.stopPropagation();
          if (!locked && !part) setPercent(value => Math.min(200, Math.max(5, value - 5 * Math.sign(event.deltaY))));
        }}>
        {timeline ? trackShot && snapshot && <TrackBackdrop snapshot={snapshot} shot={trackShot} timeMs={trackTime} />
          : <img alt="试摆背景" draggable={false} src={background} />}
        {png && !original && <img alt={part ? '待换入的原生元件' : '试摆候选'} draggable={false} src={'data:image/png;base64,' + png}
          onLoad={event => {
            if (!sample) setExtent({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
          }}
          style={{ width: subject.width / size.width * 100 + '%', height: subject.height / size.height * 100 + '%',
            left: subject.position.x / size.width * 100 + '%', top: subject.position.y / size.height * 100 + '%',
            transform: 'translate(-50%, -50%) rotate(' + -(shot.camera?.rotationDeg ?? 0) + 'deg)' }} />}
      </div>
    </div>
    <div className="arsenal-preview-tools">
      {(part || prop || timeline) && <Button variant="secondary" aria-pressed={original} onClick={() => setOriginal(!original)}>{original ? '看试装' : '看原镜'}</Button>}
      {!part && <>
      <input aria-label="试摆大小" type="range" min="5" max="200" value={percent} disabled={locked}
        onChange={event => setPercent(event.target.valueAsNumber)} />
      <output>{percent}%</output>
      <IconButton aria-label="重置试摆" title="重置试摆" variant="secondary" disabled={locked}
        icon={<RotateCcw size={16} />} onClick={() => { setPosition(shot.start ?? center); setPercent(prop ? 100 : 65); }} /></>}
      {status && <span role={busy || pending ? 'status' : 'alert'}>{status}</span>}
      {sequence && preview && preview.target.frameCount > 1 &&
        <ArsenalFrameClip invoke={invoke} preview={preview} value={range} onChange={onRange} onSeek={onSeek} disabled={busy || pending} />}
      {sequence && <IconButton aria-label={playLabel} title={playLabel} variant="secondary" disabled={busy || invalid}
        icon={pending ? <Square size={16} /> : playing ? <Pause size={16} /> : <Play size={16} />}
        onClick={() => void playback.toggle()} />}
      {count > 1 && <>
        <IconButton aria-label="试摆上一帧" variant="secondary" icon={<ChevronLeft size={16} />}
          disabled={pending || busy || index === 0} onClick={() => seek(index - 1)} />
        <output>{(sample?.frameIndex ?? index) + 1} / {preview?.target.frameCount}</output>
        <IconButton aria-label="试摆下一帧" variant="secondary" icon={<ChevronRight size={16} />}
          disabled={pending || busy || index + 1 >= count} onClick={() => seek(index + 1)} />
      </>}
      {preview && <select aria-label="试摆采用方式" value={mode} disabled={busy || pending} onChange={event => {
        const next = event.target.value as Mode;
        onMode(next);
        if (sample && next === 'snapshot') onSeek(sample.frameIndex);
      }}>{modeOptions}</select>}
      <Button aria-label="采用试摆" disabled={busy || pending || !preview || invalid || incompatible} onClick={() => onPlace({ position, fit })}>{part ? '确认换件' : timeline ? '插入片段' : prop ? '叠放道具' : '放入镜头'}</Button>
    </div>
  </div>;
  return fullscreen ? createPortal(<div className="arsenal-screen">{content}</div>, document.body) : content;
}
