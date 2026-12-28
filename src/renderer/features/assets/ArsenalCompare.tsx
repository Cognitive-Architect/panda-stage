import { useCallback, useState, type CSSProperties, type PointerEvent } from 'react';
import { ZoomIn } from 'lucide-react';
import type { ArsenalCard } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import { backgrounds } from './ArsenalPreview';
import { findVisibleImageBounds, type NormalizedOpaqueBounds } from '../../../shared/visible-image-bounds';

type Subject = { width: number; height: number; area: NormalizedOpaqueBounds; ground?: number };
type Measured = Subject & { identity: string; moving: boolean };
export function comparisonIdentity(card: ArsenalCard) {
  const { relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex } = card.candidate;
  return JSON.stringify([card.id, relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex, card.frameIndex, card.frameCount, card.originalSize?.width, card.originalSize?.height]);
}

function dimensions({ width, height, area, ground }: Subject, original: boolean) {
  const unit = original ? 1 : height * area.height;
  return { w: width / unit, h: height / unit, area,
    ground: ground !== undefined && Number.isFinite(ground) && ground >= 0 && ground <= 1 ? ground : area.y + area.height };
}

// Both 3:2 panels share one scale and baseline. Transparent margins can
// extend past the panel, but the visible pixels of both subjects fit.
export function comparisonBox(current: Subject, peer: Subject, original: boolean) {
  const { w, h, area, ground } = dimensions(current, original);
  const other = dimensions(peer, original);
  // A chosen ground can be above a trailing dress/prop or below the
  // visible artwork. Reserve the common space on both sides of the line.
  const currentAbove = ground === area.y + area.height ? h * area.height : h * (ground - area.y);
  const peerAbove = other.ground === other.area.y + other.area.height ? other.h * other.area.height : other.h * (other.ground - other.area.y);
  const above = Math.max(0, currentAbove, peerAbove);
  const below = Math.max(0, h * (area.y + area.height - ground), other.h * (other.area.y + other.area.height - other.ground));
  const scale = Math.min(144 / Math.max(w * area.width, other.w * other.area.width), 96 / (above + below));
  const width = w * scale / 1.5, height = h * scale;
  const baseline = 98 - below * scale;
  return { width, height, left: 50 - width * (area.x + area.width / 2), top: baseline - height * ground };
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
  const [subjects, setSubjects] = useState<Record<string, Measured>>({});
  const [grounds, setGrounds] = useState<Record<string, { identity: string; y: number }>>({});
  const [groundPicking, setGroundPicking] = useState(false);
  const resetGrounds = useCallback(() => {
    setGroundPicking(false);
    setGrounds(old => Object.keys(old).length ? {} : old);
  }, []);
  const prune = useCallback((cards: readonly ArsenalCard[]) => {
    const live = new Map(cards.map(card => [card.id, comparisonIdentity(card)]));
    setGrounds(old => {
      const next = Object.fromEntries(Object.entries(old).filter(([id, row]) => live.get(id) === row.identity));
      return Object.keys(next).length === Object.keys(old).length ? old : next;
    });
    setSubjects(old => {
      const next = Object.fromEntries(Object.entries(old).filter(([id, row]) => live.get(id) === row.identity));
      return Object.keys(next).length === Object.keys(old).length ? old : next;
    });
  }, []);
  function measure(card: ArsenalCard, image: HTMLImageElement, size?: ArsenalCard['originalSize'], moving = false) {
    const next = subject(image, size);
    if (next) setSubjects(old => ({ ...old, [card.id]: { ...next, identity: comparisonIdentity(card), moving } }));
  }
  function hasGround(card: ArsenalCard) {
    return grounds[card.id]?.identity === comparisonIdentity(card);
  }
  function clearGround(card: ArsenalCard) {
    setGrounds(old => { const next = { ...old }; delete next[card.id]; return next; });
  }
  function groundValue(card: ArsenalCard) {
    const a = subjects[card.id];
    if (!a || a.identity !== comparisonIdentity(card) || a.moving) return;
    return hasGround(card) ? grounds[card.id]!.y : a.area.y + a.area.height;
  }
  function adjustGround(card: ArsenalCard, y: number) {
    const identity = comparisonIdentity(card);
    if (!groundPicking || zoom || groundValue(card) === undefined || !Number.isFinite(y) || y < 0 || y > 1) return;
    setGrounds(old => ({ ...old, [card.id]: { identity, y } }));
  }
  function pickGround(card: ArsenalCard, image: HTMLImageElement, clientX: number, clientY: number) {
    const measured = subjects[card.id], identity = comparisonIdentity(card);
    if (!groundPicking || zoom || !measured || measured.identity !== identity || measured.moving) return;
    const { left, top, width, height } = image.getBoundingClientRect();
    // Images use object-fit:contain. Exclude letterbox space, not only the DOM
    // element's outer rectangle, to record the actual shown still coordinates.
    const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    if (!(w > 0 && h > 0) || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    const x = (clientX - left - (width - w) / 2) / w, y = (clientY - top - (height - h) / 2) / h;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    adjustGround(card, y);
  }
  function measuredPair(card: ArsenalCard, peer?: ArsenalCard, moving = false) {
    const other = peer ?? card;
    const a = subjects[card.id], b = subjects[other.id];
    if (!a || !b || a.identity !== comparisonIdentity(card) || b.identity !== comparisonIdentity(other)) return;
    const explicit = !moving && !a.moving && !b.moving;
    const left: Subject = { ...a, ...(explicit && hasGround(card) && { ground: grounds[card.id]!.y }) };
    const right: Subject = { ...b, ...(explicit && hasGround(other) && { ground: grounds[other.id]!.y }) };
    const box = comparisonBox(left, right, original && !!card.originalSize && !!peer?.originalSize);
    return { box, line: explicit && (hasGround(card) || hasGround(other))
      ? box.top + box.height * (left.ground ?? left.area.y + left.area.height) : undefined };
  }
  function style(card: ArsenalCard, peer?: ArsenalCard, moving = false): CSSProperties | undefined {
    const pair = measuredPair(card, peer, moving);
    if (!pair) return;
    const { box } = pair;
    return { width: box.width + '%', height: box.height + '%', top: box.top + '%', left: box.left + '%', position: 'absolute' };
  }
  function groundLine(card: ArsenalCard, peer?: ArsenalCard, moving = false) {
    return measuredPair(card, peer, moving)?.line;
  }
  const tools = (known: boolean, stopMotion: () => void) => <>
    <Button variant={groundPicking ? 'primary' : 'secondary'} aria-label="标记静帧地面" aria-pressed={groundPicking}
      onClick={() => { stopMotion(); setZoom(false); setGroundPicking(value => !value); }}>标记静帧地面</Button>
    {groundPicking && <small>点击静帧图像或用地面位置滑条调整；动态试播不沿用手工地面。</small>}
    <Button aria-label="原图比例" aria-pressed={known && original} variant="secondary" disabled={!known}
      title={!known ? '旧卡需重新精查并加入选集后再按原图比例对照' : original ? '切换为统一高度' : '切换为原图比例'}
      onClick={() => setOriginal(!original)}>{known && original ? '原图比例' : '统一高度'}</Button>
    <IconButton aria-label="同步放大" title={zoom ? '恢复全图' : '同步放大 · 移动鼠标对照细节'} aria-pressed={zoom}
      icon={<ZoomIn size={16} />} variant={zoom ? 'primary' : 'secondary'} onClick={() => { setGroundPicking(false); setZoom(!zoom); }} />
    {backgrounds.map(([id, label, Icon]) => <IconButton key={id} aria-label={'对比' + label}
      title={label} aria-pressed={id === background} variant={id === background ? 'primary' : 'secondary'}
      icon={<Icon size={16} />} onClick={() => setBackground(id)} />)}
  </>;
  return { zoom, background, tools, measure, style, groundPicking, pickGround, adjustGround, groundValue, hasGround, clearGround, groundLine, resetGrounds, prune };
}
