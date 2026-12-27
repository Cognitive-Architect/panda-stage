import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, RotateCcw, X } from 'lucide-react';
import type { CameraView } from '../../../domain/camera-projection';
import type { Point } from '../../../domain/geometry/viewportTransform';
import { Button, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import { fittedTrial, stagePoint, type StageSize, type TrialBox } from './arsenalStaging';
import './arsenal-stage.css';

export type ShotTrial = {
  png: string; shotId: string; name: string; camera?: CameraView; start?: Point;
};

export function ArsenalStage({ shot, size, label, png, fullscreen, busy, locked, message, controls, onPlace, onClose, onStep }: {
  shot: ShotTrial; size: StageSize; label: string; png?: string; fullscreen?: boolean;
  busy: boolean; locked: boolean; message?: string; controls: ReactNode;
  onPlace(box: TrialBox): void; onClose?(): void; onStep(delta: number): void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const offset = useRef<(Point & { pointer: number }) | null>(null);
  const [canvas, setCanvas] = useState<StageSize>();
  const center = { x: size.width / 2, y: size.height / 2 };
  const [position, setPosition] = useState(shot.start ?? center);
  const [percent, setPercent] = useState(65);
  const fit = { width: size.width * percent / 100, height: size.height * percent / 100 };
  const [extent, setExtent] = useState<StageSize>();
  const subject = extent ? fittedTrial(extent, fit) : fit;
  useLayoutEffect(() => {
    dialog.current?.focus({ preventScroll: true });
    const el = viewport.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setCanvas(fittedTrial({ width: size.width, height: size.height },
      { width: el.clientWidth, height: el.clientHeight })));
    observer.observe(el);
    return () => observer.disconnect();
  }, [size.width, size.height]);
  function pointer(event: PointerEvent<HTMLDivElement>) {
    return stagePoint(event.currentTarget.getBoundingClientRect(), size, { x: event.clientX, y: event.clientY });
  }
  function drag(event: PointerEvent<HTMLDivElement>) {
    const origin = offset.current;
    if (origin?.pointer !== event.pointerId || locked) return;
    const at = pointer(event);
    setPosition({ x: Math.max(0, Math.min(size.width, at.x - origin.x)),
      y: Math.max(0, Math.min(size.height, at.y - origin.y)) });
  }
  const content = <div className="arsenal-preview arsenal-stage" ref={dialog} role="dialog" aria-modal="true" tabIndex={-1}
    aria-label="镜头试摆" onKeyDown={event => {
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
      <strong title={shot.name}>{shot.name}</strong>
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
          if (locked || event.button !== 0 || !event.isPrimary) return;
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
          if (!locked) setPercent(value => Math.min(200, Math.max(5, value - 5 * Math.sign(event.deltaY))));
        }}>
        <img alt="试摆背景" draggable={false} src={'data:image/png;base64,' + shot.png} />
        {png && <img alt="试摆候选" draggable={false} src={'data:image/png;base64,' + png}
          onLoad={event => setExtent({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          style={{ width: subject.width / size.width * 100 + '%', height: subject.height / size.height * 100 + '%',
            left: position.x / size.width * 100 + '%', top: position.y / size.height * 100 + '%',
            transform: 'translate(-50%, -50%) rotate(' + -(shot.camera?.rotationDeg ?? 0) + 'deg)' }} />}
      </div>
    </div>
    <div className="arsenal-preview-tools">
      <input aria-label="试摆大小" type="range" min="5" max="200" value={percent} disabled={locked}
        onChange={event => setPercent(event.target.valueAsNumber)} />
      <output>{percent}%</output>
      <IconButton aria-label="重置试摆" title="重置试摆" variant="secondary" disabled={locked}
        icon={<RotateCcw size={16} />} onClick={() => { setPosition(center); setPercent(65); }} />
      {message && <span role={busy ? 'status' : 'alert'}>{message}</span>}
      {controls}
      <Button aria-label="采用试摆" disabled={busy || !png} onClick={() => onPlace({ position, fit })}>放入镜头</Button>
    </div>
  </div>;
  return fullscreen ? createPortal(<div className="arsenal-screen">{content}</div>, document.body) : content;
}
