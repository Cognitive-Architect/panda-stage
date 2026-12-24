import { buildCubicBezierArcLengthTable, sampleCubicBezierAtArcFraction } from './geometry/cubicBezierPath';
import { frameIndexForTimeMs, frameTimeMs } from './timeline/frame-grid';
import type { LayerProceduralController, ProceduralBakeKey } from './models/layerProceduralMotion';

type LayerRoot = { readonly x: number; readonly y: number };
type LayerSurface = LayerRoot & { readonly scaleX: number; readonly scaleY: number; readonly rotationDeg: number; readonly flipX?: boolean };
type Curve = Extract<LayerProceduralController, { kind: 'path' }>['curve'];
const arcTables = new WeakMap<Curve, ReturnType<typeof buildCubicBezierArcLengthTable>>();
export const layerProceduralActiveAt = (controller: LayerProceduralController, timeMs: number) =>
  controller.enabled && controller.strength > 0 && timeMs >= controller.startMs && timeMs <= controller.endMs;
const fraction = (controller: LayerProceduralController, timeMs: number) =>
  Math.max(0, Math.min(1, (timeMs - controller.startMs) / (controller.endMs - controller.startMs)));

/** A bounded native cycle indexed by the authored frame clock, never by
 * elapsed playback history. Fractional queries interpolate the same grid. */
export function pathRepeatPosition(controller: LayerProceduralController, timeMs: number) {
  if (controller.kind !== 'path' || !controller.repeat || timeMs < controller.startMs || timeMs > controller.endMs) return;
  const nearest = frameIndexForTimeMs(timeMs);
  const floor = Math.max(0, nearest - Number(frameTimeMs(nearest) > timeMs));
  const position = floor + (timeMs - frameTimeMs(floor)) / (frameTimeMs(floor + 1) - frameTimeMs(floor)) -
    frameIndexForTimeMs(controller.startMs) + controller.repeat.phaseFrames;
  const repeatIndex = Math.floor(position / controller.repeat.periodFrames);
  const phaseFrame = position - repeatIndex * controller.repeat.periodFrames;
  return { repeatIndex, phaseFrame, fraction: phaseFrame / controller.repeat.periodFrames };
}

/** Formal controller contribution, used directly for both live motion and range baking. */
export function sampleUnbakedProceduralController(controller: LayerProceduralController, timeMs: number): ProceduralBakeKey {
  const progress = fraction(controller, timeMs);
  const { strength } = controller;
  if (controller.kind === 'path') {
    let table = arcTables.get(controller.curve);
    if (!table) { table = buildCubicBezierArcLengthTable(controller.curve); arcTables.set(controller.curve, table); }
    const position = pathRepeatPosition(controller, timeMs)?.fraction ?? progress;
    const t = controller.speed === 'ease-in-out' ? position * position * (3 - 2 * position) : position;
    const p = sampleCubicBezierAtArcFraction(table, t);
    return { timeMs, x: p.x * strength, y: p.y * strength, amount: 1 };
  }
  if (controller.kind === 'spring') {
    const t = progress;
    // No state/history advances outside this finite interval.
    const shift = t <= 0 || t >= 1 ? 0 : Math.sin(2 * Math.PI * controller.cycles * t) *
      Math.exp(-controller.decay * t) * (1 - t) ** 2 * strength;
    return { timeMs, x: controller.displacement.x * shift, y: controller.displacement.y * shift, amount: 1 };
  }
  if (controller.kind === 'contact') return { timeMs, ...controller.anchor, amount: strength };
  const amount = progress <= 0 || progress >= 1 ? 0 : Math.sin(Math.PI * progress) ** 2 * strength * controller.squeeze;
  return { timeMs, ...controller.pivot, amount };
}

export function sampleLayerProceduralController(controller: LayerProceduralController, timeMs: number): ProceduralBakeKey | null {
  if (!controller.enabled) return null;
  const baked = controller.bakedRanges?.find(range => timeMs >= range.startMs && timeMs <= range.endMs);
  if (!baked) return layerProceduralActiveAt(controller, timeMs) ? sampleUnbakedProceduralController(controller, timeMs) : null;
  let lo = 0, hi = baked.keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (baked.keys[mid]!.timeMs <= timeMs) lo = mid; else hi = mid;
  }
  const a = baked.keys[lo]!, b = baked.keys[hi]!;
  if (a.timeMs === timeMs) return a;
  if (b.timeMs === timeMs) return b;
  const progress = (timeMs - a.timeMs) / (b.timeMs - a.timeMs);
  return { timeMs, x: a.x + (b.x - a.x) * progress, y: a.y + (b.y - a.y) * progress,
    amount: a.amount + (b.amount - a.amount) * progress };
}

export function sampleLayerProceduralRoot(root: LayerRoot, controllers: readonly LayerProceduralController[], timeMs: number, authoredFrameTimeMs = timeMs) {
  let x = root.x, y = root.y;
  let contact: { id: string; value: ProceduralBakeKey } | undefined;
  const activeIds: string[] = [];
  const repeats: { id: string; repeatIndex: number; phaseFrame: number }[] = [];
  for (const controller of controllers) {
    const sampleTime = controller.kind === 'path' && controller.repeat ? authoredFrameTimeMs : timeMs;
    const value = sampleLayerProceduralController(controller, sampleTime);
    if (!value) continue;
    activeIds.push(controller.id);
    const repeat = pathRepeatPosition(controller, sampleTime);
    if (repeat) repeats.push({ id: controller.id, repeatIndex: repeat.repeatIndex, phaseFrame: repeat.phaseFrame });
    if (controller.kind === 'path' || controller.kind === 'spring') { x += value.x; y += value.y; }
    else if (controller.kind === 'contact') contact = { id: controller.id, value };
  }
  if (contact) {
    x += (contact.value.x - x) * contact.value.amount;
    y += (contact.value.y - y) * contact.value.amount;
  }
  return { x, y, activeIds, contactId: contact?.id, ...(repeats.length ? { repeats } : {}) };
}

/** After IK/end-effector solving: scale only the painted layer around its local contact pivot. */
export function sampleLayerProceduralSurface<T extends LayerSurface>(
  row: T,
  controllers: readonly LayerProceduralController[],
  timeMs: number,
  lockedPivot?: LayerRoot,
): T {
  let result = row;
  for (const controller of controllers) {
    if (controller.kind !== 'squash') continue;
    const sampled = sampleLayerProceduralController(controller, timeMs);
    if (!sampled?.amount) continue;
    const compression = Math.max(0.2, 1 - sampled.amount);
    const newX = result.scaleX / compression, newY = result.scaleY * compression;
    const pivot = lockedPivot ?? sampled;
    const dx = (result.scaleX - newX) * pivot.x * (result.flipX ? -1 : 1), dy = (result.scaleY - newY) * pivot.y;
    const radians = result.rotationDeg * Math.PI / 180;
    const cosine = Math.cos(radians), sine = Math.sin(radians);
    result = { ...result, x: result.x + dx * cosine - dy * sine, y: result.y + dx * sine + dy * cosine, scaleX: newX, scaleY: newY };
  }
  return result;
}
