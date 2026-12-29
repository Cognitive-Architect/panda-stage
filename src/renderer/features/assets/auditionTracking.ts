import { invertAffineMatrix } from '../../../shared/affine-matrix';
import { pointThroughContactMatrix } from '../../../domain/services/LayerContactMarkService';
import type { Sample } from './auditionClock';

export type Point = { x: number; y: number };
export type Region = Point & { size: number };
export type Reading = Point & { source: '圈选' | '分件' | '图像' | '失跟'; change?: number };
export type Track = { region: Region; start: number; part?: string; points: Map<number, Reading> };
export type Plane = { width: number; height: number; data: Uint8ClampedArray };
export const sourceBox = (sample?: Sample) => sample?.sourceRect ?? { x: 0, y: 0,
  width: sample?.originalSize?.width ?? 1, height: sample?.originalSize?.height ?? 1 };
const decoded = new WeakMap<Sample, Promise<Plane | undefined>>();

function decode(sample: Sample) {
  const hit = decoded.get(sample);
  if (hit) return hit;
  const pending = (async () => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + sample.pngBase64;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  })().catch(() => undefined);
  decoded.set(sample, pending);
  return pending;
}

// Premultiplied thumbnail samples: transparent margins have no colour.
function patchScore(image: Plane, frame: Sample, region: Region, reference?: number[]) {
  const box = sourceBox(frame), scaleX = image.width / box.width, scaleY = image.height / box.height;
  const { data, width, height } = image;
  const values: number[] = [];
  let total = 0, count = 0, visible = 0;
  for (let j = -5; j <= 5; j++) for (let i = -5; i <= 5; i++) {
    const u = Math.floor((region.x + region.size * i / 11 - box.x) * scaleX);
    const v = Math.floor((region.y + region.size * j / 11 - box.y) * scaleY);
    const index = (u + width * v) * 4;
    const alpha = u >= 0 && v >= 0 && u < width && v < height ? data[index + 3]! : 0;
    if (alpha > 16) visible++;
    for (let k = 0; k < 4; k++) {
      const value = k === 3 ? alpha : alpha ? data[index + k]! * alpha / 255 : 0;
      if (reference) total += Math.abs(reference[count]! - value);
      else values.push(value);
      count++;
    }
  }
  return { values, score: visible < 4 ? Infinity : total / count };
}

function match(image: Plane, sample: Sample, seed: Region, prior: Point, previous: Sample, reference: number[]) {
  const before = sourceBox(previous), now = sourceBox(sample);
  const step = Math.max(0.5, seed.size / 9);
  const travel = { x: prior.x + now.x - before.x, y: prior.y + now.y - before.y };
  let best: Point = prior, score = Infinity;
  function scan(center: Point, stride: number, radius: number) {
    for (let j = -radius; j <= radius; j++) for (let i = -radius; i <= radius; i++) {
      const x = center.x + i * stride, y = center.y + j * stride;
      const value = patchScore(image, sample, { x, y, size: seed.size }, reference).score +
        2 * Math.hypot(x - travel.x, y - travel.y) / seed.size;
      if (value < score) { best = { x, y }; score = value; }
    }
  }
  scan(travel, step * 1.5, 7);
  if (Math.hypot(travel.x - prior.x, travel.y - prior.y) > step) scan(prior, step, 4);
  scan(best, step / 3, 3);
  scan(best, step / 9, 2);
  return score <= 38 ? best : undefined;
}

function cut(previous: Plane, current: Plane) {
  let changed = 0;
  for (let row = 0; row < 9; row++) for (let col = 0; col < 9; col++) {
    const pixel = (p: Plane) => 4 * (Math.floor((row + 0.5) * p.height / 9) * p.width + Math.floor((col + 0.5) * p.width / 9));
    const u = pixel(previous), v = pixel(current);
    if ([0, 1, 2, 3].some(k => Math.abs(previous.data[u + k]! - current.data[v + k]!) > 80)) changed++;
  }
  return changed > 48;
}

/** Follow the nearest unique authored attachment (including IK-transformed
 * parts). Flattened images use a local template. After loss, keep the last
 * reliable world point; do not snap to a later look-alike. */
export async function followRegion(frames: ReadonlyMap<number, Sample | null>, start: number,
  region: Region, active: () => boolean, read: (frame: Sample) => Promise<Plane | undefined> = decode): Promise<Track | undefined> {
  const base = frames.get(start);
  const anchor = base && await read(base);
  if (!base || !anchor || !active()) return;
  const reference = patchScore(anchor, base, region);
  if (!Number.isFinite(reference.score)) return;
  const nearest = base.parts?.flatMap(({ path, matrix }) => {
    const inverse = invertAffineMatrix(matrix);
    const distance = Math.hypot(matrix.tx - region.x, matrix.ty - region.y);
    return inverse && distance <= region.size * 0.75 ? [{ path, distance, local: pointThroughContactMatrix(inverse, region) }] : [];
  }).sort((a, b) => a.distance - b.distance);
  const part = nearest?.[0] && (!nearest[1] || nearest[1].distance - nearest[0].distance > region.size * 0.08) ? nearest[0] : undefined;
  const points = new Map<number, Reading>([[start, { x: region.x, y: region.y, source: '圈选', change: 0 }]]);
  const indices = [...frames.keys()].sort((a, b) => a - b);
  for (const direction of [1, -1]) {
    let last: Point = region, prior = base, previous = anchor, lost = false;
    for (let i = indices.indexOf(start) + direction; i >= 0 && i < indices.length; i += direction) {
      if (!active()) return;
      const frame = indices[i]!, sample = frames.get(frame);
      const pixels = !lost && sample && await read(sample);
      let point: Point | undefined;
      if (pixels && sample && !cut(previous, pixels)) {
        if (part) {
          const current = sample.parts?.find(p => p.path === part.path);
          if (current) {
            const position = pointThroughContactMatrix(current.matrix, part.local);
            if (patchScore(pixels, sample, { ...position, size: region.size }, reference.values).score < 58) point = position;
          }
        } else point = match(pixels, sample, region, last, prior, reference.values);
        prior = sample; previous = pixels;
      }
      if (point) last = point; else lost = true;
      const change = !lost && pixels && sample ? patchScore(pixels, sample, { ...last, size: region.size }, reference.values).score : undefined;
      points.set(frame, { x: last.x, y: last.y, source: lost ? '失跟' : part ? '分件' : '图像', change });
    }
  }
  return { start, region, part: part?.path, points };
}
