import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { LibraryAspect, LibraryVisualContrast } from '../../../shared/fla-library-api';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Crop, Maximize, Minus, Moon, Palette, Plus, Sun, X, Grid2X2 } from 'lucide-react';
import { Button, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import type { PictureRequest } from './FlaPictureGrid';
import { freezeVideo } from './arsenalReference';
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

const aspects = [
  ['appearance', '外观', '比较选区的整体画面'],
  ['identity', '身份线索（推测）', '圈住脸部或身份特征，仅比较明暗结构，不确认同一演员'],
  ['mood', '气质线索（推测）', '比较纹理、配色与构图，不判断真实情绪'],
  ['style', '画风', '参考配色、线条对比和整体画面'],
  ['pose', '姿势', '比较选区内的轮廓和方向'],
  ['outfit', '服装', '圈住衣服，比较配色与外观'],
  ['color', '颜色', '比较配色，忽略颜色的位置'],
  ['composition', '构图', '比较颜色在画面中的位置'],
] as const;

export const backgrounds = [['checker', '棋盘背景', Grid2X2], ['dark', '深色背景', Moon], ['light', '浅色背景', Sun]] as const;
export function ArsenalPreview({ label, png, file, onClose, onStep, onFind, onContrast, onRemember, cropping, message, fullscreen }: {
  fullscreen?: boolean;
  label: string; png?: string; file?: File; onClose(): void; onStep?(direction: number): void;
  onFind?(region: Region | undefined, image: HTMLImageElement, aspect: LibraryAspect): void; onContrast?(conditions: LibraryVisualContrast[]): void; onRemember?(region: Region | undefined, aspect: LibraryAspect, avoid?: boolean): void; cropping: boolean; message?: string;
}) {
  const [url, setUrl] = useState<string>();
  const [still, setStill] = useState<string>();
  const [mediaError, setMediaError] = useState('');
  const [ready, setReady] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const movie = file?.type.startsWith('video/');
  const picking = movie && !still;
  const src = png ? 'data:image/png;base64,' + png : movie ? still : url;
  useEffect(() => {
    if (!file) return;
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  const [aspect, setAspect] = useState<LibraryAspect>('appearance');
  const [crop, setCrop] = useState(cropping);
  const [area, setArea] = useState<Region>();
  const [retained, setRetained] = useState<LibraryVisualContrast>();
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
    setMediaError('');
    setArea(undefined);
    setRetained(undefined);
    setSize(undefined);
    drag.current = null;
    measure();
  }, [src]);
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
      else if (picking || event.target instanceof HTMLSelectElement) return;
      else if (onStep && (event.key === 'ArrowLeft' || event.key === 'ArrowUp')) onStep(-1);
      else if (onStep && (event.key === 'ArrowRight' || event.key === 'ArrowDown')) onStep(1);
      else if (event.key === '+' || event.key === '=') zoom(1.25);
      else if (event.key === '-') zoom(0.8);
      else if (event.key === '0') fit();
      else return;
      event.preventDefault();
    }}>
    <div className="arsenal-preview-tools">
      {onStep && <IconButton aria-label="上一件" title="上一件" variant="secondary" icon={<ChevronLeft size={16} />} onClick={() => onStep(-1)} />}
      <span className="arsenal-caption" title={label}>{label}</span>
      {onStep && <IconButton aria-label="下一件" title="下一件" variant="secondary" icon={<ChevronRight size={16} />} onClick={() => onStep(1)} />}
      {movie && <Button variant="secondary" disabled={!!picking && !ready} onClick={() => {
        if (still) { setStill(undefined); setMediaError(''); return; }
        if (!video.current) return;
        try { setStill(freezeVideo(video.current)); setCrop(true); }
        catch { setMediaError('无法截取这一帧，请换一帧。'); }
      }}>{picking ? '截取当前帧' : '另选一帧'}</Button>}
      {!picking && <>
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
            icon={<Crop size={16} />} onClick={() => { setCrop(!crop); setArea(undefined); setRetained(undefined); }} />
          {crop && <select aria-label="找图关注点" value={aspect} title={aspects.find(row => row[0] === aspect)?.[2]}
            onChange={event => setAspect(event.currentTarget.value as LibraryAspect)}>
            {aspects.map(([value, name, hint]) => <option key={value} value={value} title={hint}>{name}</option>)}
          </select>}
          {crop && <Button disabled={!size || !src || !!mediaError} onClick={() => {
            if (!image.current?.naturalWidth) return;
            try { onFind(area, image.current, aspect); }
            catch { setMediaError('无法读取选区，请换一张图。'); }
          }}>{area ? '搜选区' : '搜全图'}</Button>}
          {crop && onRemember && <><Button variant="secondary" disabled={!size || !src || !!mediaError}
            onClick={() => onRemember(area, aspect)}>加入或替换此关注点参考</Button>
            <Button variant="secondary" disabled={!size || !src || !!mediaError}
              onClick={() => onRemember(area, aspect, true)}>加入或替换此关注点反例</Button></>}
          {crop && onContrast && <>
            <Button variant="secondary" disabled={!area || !size || !!mediaError} onClick={() => {
              if (!area) return;
              setRetained({ aspect, region: area, candidateRegion: area });
              setArea(undefined);
            }}>保留此选区</Button>
            {retained && <>
              <span title="仅比较候选图片相同相对位置的像素，不确认演员身份">已记保留区 · 请圈选变化区</span>
              <Button variant="secondary" onClick={() => setRetained(undefined)}>取消保留区</Button>
              <Button disabled={!area || !size || !!mediaError} onClick={() => {
                if (area) onContrast([retained, { aspect, region: area, candidateRegion: area, avoid: true }]);
              }}>变化此选区并查找</Button>
            </>}
          </>}
        </>}
      </>}
      <IconButton aria-label="退出大图" title="退出大图" icon={<X size={16} />} variant="secondary" onClick={onClose} />
    </div>
    {mediaError && <span role="alert">{mediaError}</span>}
    {movie && url && <video className="arsenal-video" controls muted preload="auto" ref={video}
      hidden={!picking} src={url} onLoadedData={() => setReady(true)} onSeeking={() => setReady(false)}
      onSeeked={() => setReady(true)} onError={() => { setReady(false); setMediaError('打不开视频，请试试 MP4 或 WebM。'); }} />}
    <div className="arsenal-viewport" ref={stage} hidden={!!picking} data-crop={crop} data-bg={background}
      style={background.startsWith('#') ? { background } : undefined}
      onWheel={event => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const center = { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
        const factor = Math.exp(-event.deltaY * 0.0015);
        setCamera(old => zoomAround(old, factor, center));
      }}
      onDoubleClick={fit} onPointerDown={event => {
        if (event.button !== 0 || !src || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: point(event), original: camera };
        if (crop) setArea(undefined);
      }}
      onPointerMove={move} onPointerUp={event => { move(event); drag.current = null; }}
      onLostPointerCapture={() => { drag.current = null; }}>
      {src ? <div className="arsenal-view-frame" style={{ ...size,
        transform: 'translate(' + camera.x + 'px,' + camera.y + 'px) scale(' + camera.zoom + ')' }}>
        <img ref={image} src={src} alt={label} onLoad={measure} draggable={false}
          onError={() => setMediaError('无法读取图片。')} />
        {crop && retained && <div className="arsenal-region" style={{ borderColor: '#50cd89',
          left: retained.region.x * 100 + '%', top: retained.region.y * 100 + '%',
          width: retained.region.width * 100 + '%', height: retained.region.height * 100 + '%' }} />}
        {crop && area && <div className="arsenal-region" style={{
          left: area.x * 100 + '%', top: area.y * 100 + '%', width: area.width * 100 + '%', height: area.height * 100 + '%',
        }} />}
      </div> : <span role="status">{message}</span>}
    </div>
  </div>;
  return fullscreen ? createPortal(<div className="arsenal-screen">{content}</div>, document.body) : content;
}
