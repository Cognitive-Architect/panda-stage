import { useState, type CSSProperties, type PointerEvent } from 'react';
import { ZoomIn } from 'lucide-react';
import type { ArsenalCard } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import { backgrounds } from './ArsenalPreview';
import { findVisibleImageBounds, type NormalizedOpaqueBounds } from '../../../shared/visible-image-bounds';

type Subject = { width: number; height: number; area: NormalizedOpaqueBounds };

function dimensions({ width, height, area }: Subject, original: boolean) {
  const unit = original ? 1 : height * area.height;
  return { w: width / unit, h: height / unit, area };
}

// Both 3:2 panels share one scale and baseline. Transparent margins can
// extend past the panel, but the visible pixels of both subjects fit.
export function comparisonBox(current: Subject, peer: Subject, original: boolean) {
  const { w, h, area } = dimensions(current, original);
  const other = dimensions(peer, original);
  const scale = Math.min(144 / Math.max(w * area.width, other.w * other.area.width),
    96 / Math.max(h * area.height, other.h * other.area.height));
  const width = w * scale / 1.5, height = h * scale;
  return { width, height, left: 50 - width * (area.x + area.width / 2), top: 98 - height * (area.y + area.height) };
}

function subject(img: HTMLImageElement, size?: ArsenalCard['originalSize']): Subject | undefined {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  if (!canvas.width || !canvas.height) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(img, 0, 0);
  const area = findVisibleImageBounds(ctx.getImageData(0, 0, canvas.width, canvas.height).data,
    canvas.width, canvas.height, 32);
  if (area) return { width: size?.width ?? canvas.width, height: size?.height ?? canvas.height, area };
}

export function panComparison(event: PointerEvent<HTMLButtonElement>) {
  const art = event.currentTarget.querySelector('.arsenal-shelf-art');
  const group = event.currentTarget.closest<HTMLElement>('.arsenal-shelf-list');
  if (!art || !group) return;
  const { left, top, width, height } = art.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (event.clientX - left) / width));
  const y = Math.min(1, Math.max(0, (event.clientY - top) / height));
  group.style.setProperty('--compare-focus', x * 100 + '% ' + y * 100 + '%');
}

export function useComparison() {
  const [original, setOriginal] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [background, setBackground] = useState('dark');
  const [subjects, setSubjects] = useState<Record<string, Subject>>({});
  function measure(id: string, image: HTMLImageElement, size?: ArsenalCard['originalSize']) {
    const next = subject(image, size);
    if (next) setSubjects(old => ({ ...old, [id]: next }));
  }
  function style(card: ArsenalCard, peer?: ArsenalCard): CSSProperties | undefined {
    const a = subjects[card.id], b = subjects[peer?.id ?? card.id];
    if (!a || !b) return;
    const box = comparisonBox(a, b, original && !!card.originalSize && !!peer?.originalSize);
    return { width: box.width + '%', height: box.height + '%', top: box.top + '%', left: box.left + '%', position: 'absolute' };
  }
  const tools = (known: boolean) => <>
    <Button aria-label="原图比例" aria-pressed={known && original} variant="secondary" disabled={!known}
      title={!known ? '旧卡需重新精查并加入选集后再按原图比例对照' : original ? '切换为统一高度' : '切换为原图比例'}
      onClick={() => setOriginal(!original)}>{known && original ? '原图比例' : '统一高度'}</Button>
    <IconButton aria-label="同步放大" title={zoom ? '恢复全图' : '同步放大 · 移动鼠标对照细节'} aria-pressed={zoom}
      icon={<ZoomIn size={16} />} variant={zoom ? 'primary' : 'secondary'} onClick={() => setZoom(!zoom)} />
    {backgrounds.map(([id, label, Icon]) => <IconButton key={id} aria-label={'对比' + label}
      title={label} aria-pressed={id === background} variant={id === background ? 'primary' : 'secondary'}
      icon={<Icon size={16} />} onClick={() => setBackground(id)} />)}
  </>;
  return { zoom, background, tools, measure, style };
}
