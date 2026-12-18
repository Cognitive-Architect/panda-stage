import { extractForegroundMask } from '../../domain/autorig-image-analysis';
import type { FootContactObservation, ReferenceFootAnchor, ReferenceShoeAnchors } from '../../domain/models/footContactObservation';
import type { VideoAsset } from '../../domain/models/asset';
import { observeFootContacts } from '../../domain/services/FootContactObservationService';
import type { OnnxPoseKeypoint, LocalOnnxRuntimeService } from './autorig/LocalOnnxRuntimeService';
import type { FlaEmbeddedVideoService } from './FlaEmbeddedVideoService';
import { decodeRgbaPng } from './sprite-sheet-atlas';

type Frame = FootContactObservation['frames'][number];
type Point = { x: number; y: number };
type Pose = Record<string, OnnxPoseKeypoint> | null;
type Image = ReturnType<typeof decodeRgbaPng>;
type Gray = { values: Uint8Array; width: number; height: number; scale: number };

function gray(image: Image): Gray {
  const scale = Math.min(1, 160 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.floor(image.width * scale)), height = Math.max(1, Math.floor(image.height * scale));
  const values = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const j = (Math.floor(y / scale) * image.width + Math.floor(x / scale)) * 4;
    values[y * width + x] = (image.data[j]! * 77 + image.data[j + 1]! * 150 + image.data[j + 2]! * 29) >> 8;
  }
  return { values, width, height, scale };
}

function nearActor(pose: Pose, point: Point) {
  const confident = Object.values(pose ?? {}).filter(p => p.confidence >= 0.35);
  if (confident.length < 4) return false;
  const xs = confident.map(p => p.x), ys = confident.map(p => p.y);
  const margin = 0.15 * (Math.max(...ys) - Math.min(...ys));
  return point.x >= Math.min(...xs) - margin && point.x <= Math.max(...xs) + margin &&
    point.y >= Math.min(...ys) - margin && point.y <= Math.max(...ys) + margin;
}

/** Reject textureless, ambiguous and high-error local matches. */
function matchPatch(before: Gray, after: Gray, start: Point, search: number): Point | undefined {
  if (before.width !== after.width || before.height !== after.height) return;
  const { width, height, scale } = before;
  const x = Math.round(start.x * scale), y = Math.round(start.y * scale);
  const radius = 2, border = search + radius;
  if (x < border || y < border || x >= width - border || y >= height - border) return;
  const samples: { x: number; y: number; value: number }[] = [];
  for (let py = -radius; py <= radius; py++) for (let px = -radius; px <= radius; px++) {
    samples.push({ x: x + px, y: y + py, value: before.values[(y + py) * width + x + px]! });
  }
  const values = samples.map(p => p.value);
  if (Math.max(...values) - Math.min(...values) < 28) return;
  let best: { dx: number; dy: number; error: number } | undefined;
  let next = Infinity;
  for (let dy = -search; dy <= search; dy++) for (let dx = -search; dx <= search; dx++) {
    const error = samples.reduce((sum, p) => sum + Math.abs(p.value - after.values[(p.y + dy) * width + p.x + dx]!), 0);
    if (!best || error < best.error) { next = best?.error ?? Infinity; best = { dx, dy, error }; }
    else next = Math.min(next, error);
  }
  if (!best || best.error / samples.length > 16 || next - best.error < 12) return;
  return { x: start.x + best.dx / scale, y: start.y + best.dy / scale };
}

function trackBackground(before: Gray, after: Gray, oldPose: Pose, pose: Pose): Frame['background'] {
  const matches: NonNullable<Frame['background']> = [];
  for (let gridY = 1; gridY < 6; gridY++) for (let gridX = 1; gridX < 8; gridX++) {
    const x = Math.round(before.width * gridX / 8), y = Math.round(before.height * gridY / 6);
    const start = { x: x / before.scale, y: y / before.scale };
    if (nearActor(oldPose, start)) continue;
    const end = matchPatch(before, after, start, 9);
    if (end && !nearActor(pose, end)) matches.push({ before: start, after: end });
  }
  return matches;
}

function appearedCut(before: Gray, after: Gray, matches: NonNullable<Frame['background']>) {
  if (before.width !== after.width || before.height !== after.height) return true;
  if (matches.length >= 3) return false;
  const histogram = (image: Gray) => {
    const bins = new Uint32Array(16);
    for (const value of image.values) bins[value >> 4]!++;
    return bins;
  };
  const left = histogram(before), right = histogram(after);
  const changed = left.reduce((sum, count, i) => sum + Math.abs(count - right[i]!), 0);
  // Prefer uncertainty on similar-color cuts/occlusions; never bridge them
  // on a guess merely because they were not positively classified as cuts.
  return changed > before.values.length * 0.76;
}

/** Estimate shoe endpoints from a compact foreground silhouette near a
 * confident ankle. Only accept the asymmetric profile of a visible shoe;
 * ambiguous/merged profiles (including multi-image smears) remain unlabelled. */
function silhouetteShoe(image: Image, ankle: OnnxPoseKeypoint, legLength: number) {
  const radius = Math.min(48, Math.round(legLength * 0.5));
  if (radius < 6) return;
  const left = Math.max(0, Math.floor(ankle.x - radius)), top = Math.max(0, Math.floor(ankle.y - radius / 3));
  const width = Math.min(image.width - left, 2 * radius + 1), height = Math.min(image.height - top, radius + 1);
  if (width < 10 || height < 5) return;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const start = ((y + top) * image.width + left) * 4;
    data.set(image.data.subarray(start, start + width * 4), y * width * 4);
  }
  const { bounds, mask, foregroundPixelCount } = extractForegroundMask({ width, height, data });
  if (!bounds || foregroundPixelCount < 7 || foregroundPixelCount > width * height * 0.6 ||
      bounds.minX <= 0 || bounds.maxX >= width - 1 || bounds.maxY >= height - 1) return;
  const columnFoot = (from: number, to: number) => {
    const points: Point[] = [];
    for (let x = from; x <= to; x++) {
      let bottom = height - 1;
      while (bottom >= 0 && !mask[bottom * width + x]) bottom--;
      if (bottom >= 0 && bottom + top >= ankle.y - radius / 3) points.push({ x: x + left, y: bottom + top });
    }
    if (points.length < 2) return;
    return { x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
      y: points.reduce((sum, p) => sum + p.y, 0) / points.length };
  };
  const span = bounds.maxX - bounds.minX;
  if (span < Math.max(5, radius * 0.55)) return;
  const section = Math.max(1, Math.floor(span * 0.2));
  const a = columnFoot(bounds.minX, bounds.minX + section);
  const b = columnFoot(bounds.maxX - section, bounds.maxX);
  if (!a || !b) return;
  const aDist = Math.abs(a.x - ankle.x), bDist = Math.abs(b.x - ankle.x);
  if (Math.abs(aDist - bDist) < Math.max(2, radius * 0.2)) return;
  return aDist < bDist ? { heel: a, forefoot: b } : { heel: b, forefoot: a };
}

function trackShoes(before: Gray, after: Gray, anchors: ReferenceShoeAnchors, pose: Pose): ReferenceShoeAnchors {
  const tracked: ReferenceShoeAnchors = {};
  for (const side of ['left', 'right'] as const) {
    const ankle = pose?.[side + '_ankle'];
    const previous = anchors[side];
    if (!previous) continue;
    const track = (point?: Point) => {
      if (!point) return;
      const moved = matchPatch(before, after, point, 12);
      if (!moved) return;
      const back = matchPatch(after, before, moved, 12);
      return back && Math.hypot(back.x - point.x, back.y - point.y) <= 1.5 / after.scale &&
        (!ankle || ankle.confidence < 0.45 || Math.hypot(moved.x - ankle.x, moved.y - ankle.y) <= after.height / after.scale * 0.15) ? moved : undefined;
    };
    tracked[side] = { ankle: track(previous.ankle), heel: track(previous.heel), forefoot: track(previous.forefoot) };
  }
  return tracked;
}

export async function analyzeReferenceFootContacts(input: {
  projectRoot: string; asset: VideoAsset; firstFrame: number; lastFrame: number; shoeAnchors?: ReferenceShoeAnchors; anchors?: ReferenceFootAnchor[]; signal?: AbortSignal;
}, video: Pick<FlaEmbeddedVideoService, 'readSampleFrame'>, model: Pick<LocalOnnxRuntimeService, 'estimatePoseKeypoints'>) {
  const { asset, firstFrame, lastFrame, signal } = input;
  const timing = asset.videoTiming;
  const ticks = timing.presentationTicks;
  if (lastFrame < firstFrame || lastFrame >= ticks.length || lastFrame - firstFrame >= 144) throw new Error('参考范围超出已导入画格，或超过 144 帧。');
  // A frame-index/FPS marker must have a trustworthy source clock. Do not
  // turn variable-speed reference footage into invented constant-frame timing.
  const firstTick = ticks[0]!;
  const tick = ticks.length > 1 ? (ticks.at(-1)! - firstTick) / (ticks.length - 1) : timing.endTick - firstTick;
  if (!(tick > 0) || ticks.some((time, index) => Math.abs(time - firstTick - index * tick) > 1.01)) {
    throw new Error('此参考段是可变帧率，暂不能生成以原帧号定位的落脚提议。');
  }
  if (input.anchors?.some(anchor => anchor.frame < firstFrame || anchor.frame > lastFrame)) {
    throw new Error('请把校正点留在本次参考补分析的范围内。');
  }
  const fps = timing.timeBase.denominator / (tick * timing.timeBase.numerator);
  const frames: Frame[] = [];
  let prior: { image: Gray; pose: Pose } | undefined;
  let hasPose = false;
  let shoes = input.shoeAnchors ?? {};
  let decodedWidth = asset.width, decodedHeight = asset.height;
  for (let frame = firstFrame; frame <= lastFrame; frame++) {
    if (signal?.aborted) throw new Error('参考分析已取消。');
    const result = await video.readSampleFrame({ projectRoot: input.projectRoot, asset, sampleIndex: frame, signal });
    if (!result.ok) throw new Error(result.message);
    const image = decodeRgbaPng(result.bytes);
    decodedWidth = image.width; decodedHeight = image.height;
    const pose = await model.estimatePoseKeypoints({ ...image,
      data: new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.byteLength) });
    hasPose ||= Boolean(pose?.left_ankle || pose?.right_ankle);
    const grayFrame = gray(image);
    const background = prior ? trackBackground(prior.image, grayFrame, prior.pose, pose) : undefined;
    const cut = prior && appearedCut(prior.image, grayFrame, background ?? []);
    if (prior) shoes = !cut && (background?.length ?? 0) >= 3 ? trackShoes(prior.image, grayFrame, shoes, pose) : {};
    const local = (input.anchors ?? []).filter(anchor => anchor.frame === frame);
    for (const anchor of local) {
      if (Object.values(anchor.points).some(point => point && (point.x < 0 || point.y < 0 || point.x >= image.width || point.y >= image.height))) {
        throw new Error('校正点不在参考画格内。');
      }
      shoes[anchor.side] = { ...shoes[anchor.side], ...anchor.points };
    }
    const feet: Frame['feet'] = {};
    for (const side of ['left', 'right'] as const) {
      const anchored = local.find(anchor => anchor.side === side)?.points.ankle;
      const manual = shoes[side];
      const modeled = pose?.[side + '_ankle'];
      const anchoredAnkle = anchored ?? manual?.ankle ?? (manual?.heel && manual.forefoot ? manual.heel : undefined);
      const ankle = anchored || !modeled || modeled.confidence < 0.45
        ? anchoredAnkle ? { ...anchoredAnkle, confidence: 1 } : modeled : modeled;
      if (!ankle) continue;
      const knee = pose?.[side + '_knee'];
      const silhouette = knee && knee.confidence >= 0.45 && ankle.confidence >= 0.45
        ? silhouetteShoe(image, ankle, Math.hypot(knee.x - ankle.x, knee.y - ankle.y)) : undefined;
      const heel = manual?.heel ?? silhouette?.heel, forefoot = manual?.forefoot ?? silhouette?.forefoot;
      feet[side] = { ankle: { x: ankle.x, y: ankle.y }, confidence: ankle.confidence, heel, forefoot,
        shoeEvidence: manual?.heel && manual.forefoot ? 'manual-track' : silhouette ? 'silhouette' : undefined };
    }
    frames.push({ frame, ...(cut ? { cut: true } : {}), ...(background ? { background } : {}), feet });
    prior = { image: grayFrame, pose };
  }
  if (signal?.aborted) throw new Error('参考分析已取消。');
  const observation = observeFootContacts({ version: asset.sha256 ?? asset.id, fps, width: decodedWidth, height: decodedHeight, frames });
  // Source pixels are evidence, not coordinates in a different project.
  const proposals = observation.proposals.map(({ heel, forefoot, ...proposal }) => ({
    ...proposal, ...(heel || forefoot ? { sourceShoe: { heel, forefoot } } : {}),
  }));
  return { ...observation, proposals,
    frameClock: { fps, firstFrame, lastFrame, referenceRange: timing.referenceRange },
    observation: hasPose ? 'ankles-observed' as const : 'pose-unavailable' as const };
}
