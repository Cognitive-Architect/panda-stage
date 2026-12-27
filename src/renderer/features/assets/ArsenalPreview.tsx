import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Crop, Maximize, Minus, Moon, Palette, Plus, Sun, X, Grid2X2 } from 'lucide-react';
import { Button, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import type { PictureRequest } from './FlaPictureGrid';
import './arsenal-preview.css';

export type Region = NonNullable<NonNullable<PictureRequest['reference']>['region']>;
type Point = { x: number; y: number };
type Camera = Point & { zoom: number };
type Box = { width: number; height: number; left: number; top: number };
const home = { x: 0, y: 0, zoom: 1 };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const point = (event: PointerEvent) => ({ x: event.clientX, y: event.clientY });

export function containImage(w: number, h: number, imageWidth: number, imageHeight: number) {
  const scale = Math.min(w / imageWidth, h / imageHeight);
  return { width: imageWidth * scale, height: imageHeight * scale };
}

export function cropBetween(box: Box, a: Point, b: Point): Region | undefined {
  if (!box.width || !box.height) return;
  const x = clamp((Math.min(a.x, b.x) - box.left) / box.width, 0, 1);
  const y = clamp((Math.min(a.y, b.y) - box.top) / box.height, 0, 1);
  const width = clamp((Math.max(a.x, b.x) - box.left) / box.width, 0, 1) - x;
  const height = clamp((Math.max(a.y, b.y) - box.top) / box.height, 0, 1) - y;
  if (width * box.width < 3 || height * box.height < 3) return;
  return { x, y, width, height };
}

export function zoomAround(current: Camera, factor: number, center: Point): Camera {
  const zoom = clamp(current.zoom * factor, 0.2, 16);
  const ratio = zoom / current.zoom;
  return { zoom, x: center.x + (current.x - center.x) * ratio, y: center.y + (current.y - center.y) * ratio };
}

const backgrounds = [['checker', '棋盘背景', Grid2X2], ['dark', '深色背景', Moon], ['light', '浅色背景', Sun]] as const;
export function ArsenalPreview({ label, png, onClose, onStep, onFind, cropping, message, fullscreen }: {
  fullscreen?: boolean;
  label: string; png?: string; onClose(): void; onStep(direction: number): void;
  onFind?(region: Region): void; cropping: boolean; message?: string;
}) {
  const [crop, setCrop] = useState(cropping);
  const [area, setArea] = useState<Region>();
  const [background, setBackground] = useState('checker');
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [camera, setCamera] = useState(home);
  const dialog = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; start: Point; original: Camera } | null>(null);
  function measure() {
    const el = image.current, view = stage.current;
    if (!el?.naturalWidth || !view) return;
    setSize(containImage(view.clientWidth, view.clientHeight, el.naturalWidth, el.naturalHeight));
  }
  useLayoutEffect(() => {
    dialog.current?.focus({ preventScroll: true });
    const view = stage.current;
    if (!view || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setCamera(home);
    setArea(undefined);
    setSize(undefined);
    drag.current = null;
    measure();
  }, [png]);
  function move(event: PointerEvent) {
    const gesture = drag.current;
    if (!gesture || event.pointerId !== gesture.id || !image.current) return;
    const a = gesture.start;
    if (crop) setArea(cropBetween(image.current.getBoundingClientRect(), a, point(event)));
    else setCamera({ ...gesture.original, x: gesture.original.x + event.clientX - a.x,
      y: gesture.original.y + event.clientY - a.y });
  }
  const fit = () => setCamera(home);
  const zoom = (factor: number) => setCamera(old => zoomAround(old, factor, { x: 0, y: 0 }));
  const content = <div className="arsenal-preview" ref={dialog} role="dialog" aria-modal="true" tabIndex={-1}
    aria-label="大图预览" onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Tab') return trapDialogTabKey(dialog.current, event);
      if (event.key === 'Escape' || (event.key === ' ' && event.target === dialog.current)) onClose();
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') onStep(-1);
      else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') onStep(1);
      else if (event.key === '+' || event.key === '=') zoom(1.25);
      else if (event.key === '-') zoom(0.8);
      else if (event.key === '0') fit();
      else return;
      event.preventDefault();
    }}>
    <div className="arsenal-preview-tools">
      <IconButton aria-label="上一件" title="上一件" variant="secondary" icon={<ChevronLeft size={16} />} onClick={() => onStep(-1)} />
      <span className="arsenal-caption" title={label}>{label}</span>
      <IconButton aria-label="下一件" title="下一件" variant="secondary" icon={<ChevronRight size={16} />} onClick={() => onStep(1)} />
      <IconButton aria-label="缩小" title="缩小" variant="secondary" icon={<Minus size={16} />} onClick={() => zoom(0.8)} />
      <IconButton aria-label="适合窗口" title="适合窗口" variant="secondary" icon={<Maximize size={16} />} onClick={fit} />
      <IconButton aria-label="放大" title="放大" variant="secondary" icon={<Plus size={16} />} onClick={() => zoom(1.25)} />
      {backgrounds.map(([id, name, Icon]) =>
        <IconButton key={id} aria-label={name} title={name} variant="secondary" icon={<Icon size={16} />}
          aria-pressed={background === id} onClick={() => setBackground(id)} />)}
      <label className="arsenal-custom" title="自选背景色">
        <Palette size={16} />
        <input type="color" aria-label="自选背景色" onChange={event => setBackground(event.target.value)} />
      </label>
      {onFind && <>
        <IconButton aria-label="圈选找图" title="圈选找图" aria-pressed={crop} variant={crop ? 'primary' : 'secondary'}
          icon={<Crop size={16} />} onClick={() => { setCrop(!crop); setArea(undefined); }} />
        {crop && <Button disabled={!area || !png} onClick={() => { if (area) onFind(area); }}>搜选区</Button>}
      </>}
      <IconButton aria-label="退出大图" title="退出大图" icon={<X size={16} />} variant="secondary" onClick={onClose} />
    </div>
    <div className="arsenal-viewport" ref={stage} data-crop={crop} data-bg={background}
      style={background.startsWith('#') ? { background } : undefined}
      onWheel={event => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const center = { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
        const factor = Math.exp(-event.deltaY * 0.0015);
        setCamera(old => zoomAround(old, factor, center));
      }}
      onDoubleClick={fit} onPointerDown={event => {
        if (event.button !== 0 || !png || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: point(event), original: camera };
        if (crop) setArea(undefined);
      }}
      onPointerMove={move} onPointerUp={event => { move(event); drag.current = null; }}
      onLostPointerCapture={() => { drag.current = null; }}>
      {png ? <div className="arsenal-view-frame" style={{ ...size,
        transform: 'translate(' + camera.x + 'px,' + camera.y + 'px) scale(' + camera.zoom + ')' }}>
        <img ref={image} src={'data:image/png;base64,' + png} alt={label} onLoad={measure} draggable={false} />
        {crop && area && <div className="arsenal-region" style={{
          left: area.x * 100 + '%', top: area.y * 100 + '%', width: area.width * 100 + '%', height: area.height * 100 + '%',
        }} />}
      </div> : <span role="status">{message}</span>}
    </div>
  </div>;
  return fullscreen ? createPortal(<div className="arsenal-screen">{content}</div>, document.body) : content;
}
