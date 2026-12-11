import {
  evaluateAnimationTrackAtTime,
  inspectAnimationCurve,
  type AnimationBezier,
  type AnimationKey,
  type AnimationProperty,
  type AnimationTargetRef,
  type AnimationTrack,
  type Layer,
  type Shot,
} from '../../../domain';
import { animationTargetIdentity } from '../../../domain';

export type ValueGraphUnitGroup = 'position' | 'rotation' | 'scale' | 'opacity' | 'visibility';

export interface ValueGraphPoint {
  readonly timeMs: number;
  readonly value: number;
}

export interface ValueGraphCurveTrack {
  readonly curveId: string;
  readonly layerId: string;
  readonly layerName: string;
  readonly target: AnimationTargetRef;
  readonly property: AnimationProperty;
  readonly label: string;
  readonly unit: string;
  readonly unitGroup: ValueGraphUnitGroup;
  readonly color: string;
  readonly locked: boolean;
  readonly track: AnimationTrack;
}

export interface ValueGraphWorldHandles {
  readonly p1: ValueGraphPoint;
  readonly p2: ValueGraphPoint;
  readonly bezier: AnimationBezier;
}

export const GRAPH_PROPERTY_COLORS: Readonly<Record<AnimationProperty, string>> = {
  'transform.offsetX': '#f26d6d',
  'transform.offsetY': '#5ec98f',
  'transform.rotationDeg': '#f2b65c',
  'transform.scaleX': '#54cdf3',
  'transform.scaleY': '#b69bf2',
  'appearance.opacity': '#ef88bb',
  'appearance.visible': '#7fb4e8',
};

export const GRAPH_PROPERTY_LABELS: Readonly<Record<AnimationProperty, string>> = {
  'transform.offsetX': '位置 X',
  'transform.offsetY': '位置 Y',
  'transform.rotationDeg': '旋转',
  'transform.scaleX': '缩放 X',
  'transform.scaleY': '缩放 Y',
  'appearance.opacity': '不透明度',
  'appearance.visible': '显隐',
};

export const GRAPH_PROPERTY_UNITS: Readonly<Record<AnimationProperty, string>> = {
  'transform.offsetX': 'px',
  'transform.offsetY': 'px',
  'transform.rotationDeg': '°',
  'transform.scaleX': '×',
  'transform.scaleY': '×',
  'appearance.opacity': '',
  'appearance.visible': '',
};

export const GRAPH_BEZIER_PRESETS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly interpolation: AnimationKey['interpolationToNext'];
  readonly bezier?: AnimationBezier;
}> = [
  { id: 'linear', label: '线性', interpolation: 'linear', bezier: { x1: 1 / 3, y1: 1 / 3, x2: 2 / 3, y2: 2 / 3 } },
  { id: 'ease-in', label: '缓入', interpolation: 'ease-in', bezier: { x1: 0.42, y1: 0, x2: 1, y2: 1 } },
  { id: 'ease-out', label: '缓出', interpolation: 'ease-out', bezier: { x1: 0, y1: 0, x2: 0.58, y2: 1 } },
  { id: 'ease-in-out', label: '平滑', interpolation: 'ease-in-out', bezier: { x1: 0.42, y1: 0, x2: 0.58, y2: 1 } },
  { id: 'fast-out', label: '快出', interpolation: 'ease-out', bezier: { x1: 0.16, y1: 1, x2: 0.3, y2: 1 } },
  { id: 'step', label: '保持', interpolation: 'step' },
];

export function propertyUnitGroup(property: AnimationProperty): ValueGraphUnitGroup {
  switch (property) {
    case 'transform.offsetX':
    case 'transform.offsetY':
      return 'position';
    case 'transform.rotationDeg':
      return 'rotation';
    case 'transform.scaleX':
    case 'transform.scaleY':
      return 'scale';
    case 'appearance.opacity': return 'opacity';
    case 'appearance.visible': return 'visibility';
  }
}

/** True when all properties share a single compatible value unit group. */
export function arePropertiesValueCompatible(properties: readonly AnimationProperty[]): boolean {
  if (properties.length <= 1) return true;
  const first = propertyUnitGroup(properties[0]!);
  return properties.every((prop) => propertyUnitGroup(prop) === first);
}

/** Collect all animated property tracks across a shot (both `animationClip` and `layerMotionTracks`). */
export function collectShotGraphCurveTracks(shot: Shot): ValueGraphCurveTrack[] {
  const result: ValueGraphCurveTrack[] = [];
  for (const layer of shot.layers) {
    const tracks = collectLayerAnimationTracks(layer);
    for (const track of tracks) {
      if (track.keys.length === 0 || track.property === 'appearance.visible') continue;
      const targetId = animationTargetIdentity(track.target);
      result.push({
        curveId: `${layer.id}|${targetId}|${track.property}`,
        layerId: layer.id,
        layerName: layer.name,
        target: track.target,
        property: track.property,
        label: `${layer.name} · ${GRAPH_PROPERTY_LABELS[track.property] ?? track.property}`,
        unit: GRAPH_PROPERTY_UNITS[track.property] ?? '',
        unitGroup: propertyUnitGroup(track.property),
        color: GRAPH_PROPERTY_COLORS[track.property] ?? '#54cdf3',
        locked: layer.locked,
        track,
      });
    }
  }
  return result;
}

export function collectLayerAnimationTracks(layer: Layer): AnimationTrack[] {
  return [...(layer.shotMotion?.tracks ?? [])];
}

/**
 * Sample a single segment `[fromKey, toKey]` directly through the formal
 * `evaluateAnimationTrackAtTime` evaluator so rising, falling, flat, step,
 * cubic Bézier, `curve.window`, and rich-easing baked tracks match runtime output.
 */
export function sampleValueGraphSegment(
  track: Pick<AnimationTrack, 'keys'>,
  fromKey: AnimationKey,
  toKey: AnimationKey,
  steps = 28,
): ValueGraphPoint[] {
  if (toKey.timeMs <= fromKey.timeMs) {
    return [{ timeMs: fromKey.timeMs, value: fromKey.value }];
  }
  if (fromKey.interpolationToNext === 'step' && !fromKey.curveToNext) {
    return [
      { timeMs: fromKey.timeMs, value: fromKey.value },
      { timeMs: toKey.timeMs, value: fromKey.value },
      { timeMs: toKey.timeMs, value: toKey.value },
    ];
  }
  const count = Math.max(4, Math.min(96, Math.round(steps)));
  const points: ValueGraphPoint[] = [];
  const span = toKey.timeMs - fromKey.timeMs;
  for (let i = 0; i <= count; i += 1) {
    const t = i === count ? toKey.timeMs : fromKey.timeMs + (span * i) / count;
    const value =
      i === 0
        ? fromKey.value
        : i === count
          ? toKey.value
          : evaluateAnimationTrackAtTime(track, t);
    points.push({ timeMs: t, value });
  }
  return points;
}

/**
 * Sample an entire property track across its authored range (plus flat hold
 * extensions to `0` and `durationMs` when visible).
 */
export function sampleValueGraphTrack(
  track: Pick<AnimationTrack, 'keys'>,
  durationMs: number,
  stepsPerSegment = 28,
): ValueGraphPoint[] {
  if (track.keys.length === 0) return [];
  const points: ValueGraphPoint[] = [];
  const first = track.keys[0]!;
  if (first.timeMs > 0) {
    points.push({ timeMs: 0, value: first.value });
  }
  for (let i = 0; i < track.keys.length - 1; i += 1) {
    const seg = sampleValueGraphSegment(track, track.keys[i]!, track.keys[i + 1]!, stepsPerSegment);
    if (points.length > 0 && seg.length > 0) {
      const last = points[points.length - 1]!;
      const head = seg[0]!;
      if (last.timeMs === head.timeMs && last.value === head.value) {
        points.push(...seg.slice(1));
        continue;
      }
    }
    points.push(...seg);
  }
  const lastKey = track.keys[track.keys.length - 1]!;
  if (points.length === 0) {
    points.push({ timeMs: lastKey.timeMs, value: lastKey.value });
  }
  if (durationMs > lastKey.timeMs) {
    points.push({ timeMs: durationMs, value: lastKey.value });
  }
  return points;
}

/**
 * Convert an editable normalized Bézier segment into real `(timeMs, value)` world handles.
 * Returns `null` when the segment cannot be faithfully edited with handles (e.g. `step`,
 * non-equivalent `curve.window`, zero duration, or equal endpoint values `v0 === v1`).
 *
 * Adapted from Godot `animation_bezier_editor.cpp` (5ba7e0a, MIT) handle coordinate math.
 */
export function bezierHandlesToWorld(
  fromKey: AnimationKey,
  toKey: AnimationKey,
  overrideBezier?: AnimationBezier,
): ValueGraphWorldHandles | null {
  const dt = toKey.timeMs - fromKey.timeMs;
  const dv = toKey.value - fromKey.value;
  if (dt <= 0 || Math.abs(dv) <= 1e-9) return null;
  const inspected = inspectAnimationCurve(
    fromKey.interpolationToNext,
    overrideBezier ? { bezier: overrideBezier } : fromKey.curveToNext,
  );
  if (!inspected.canDragHandles || !inspected.equivalentBezier) return null;
  const bezier = overrideBezier ?? inspected.equivalentBezier;
  return {
    bezier,
    p1: {
      timeMs: fromKey.timeMs + bezier.x1 * dt,
      value: fromKey.value + bezier.y1 * dv,
    },
    p2: {
      timeMs: fromKey.timeMs + bezier.x2 * dt,
      value: fromKey.value + bezier.y2 * dv,
    },
  };
}

/**
 * Invert dragged world `(timeMs, value)` back into a legal Panda `AnimationBezier`
 * (`x1, y1, x2, y2 ∈ [0, 1]`, `x1 <= x2`), correctly handling falling curves (`v1 < v0`).
 */
export function worldHandleToBezier(
  fromKey: AnimationKey,
  toKey: AnimationKey,
  current: AnimationBezier,
  which: 'first' | 'second',
  worldTimeMs: number,
  worldValue: number,
): AnimationBezier | null {
  const dt = toKey.timeMs - fromKey.timeMs;
  const dv = toKey.value - fromKey.value;
  if (dt <= 0 || Math.abs(dv) <= 1e-9) return null;
  const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
  const rawX = clamp01((worldTimeMs - fromKey.timeMs) / dt);
  const rawY = clamp01((worldValue - fromKey.value) / dv);
  if (which === 'first') {
    return {
      x1: Math.min(rawX, current.x2),
      y1: rawY,
      x2: current.x2,
      y2: current.y2,
    };
  }
  return {
    x1: current.x1,
    y1: current.y1,
    x2: Math.max(rawX, current.x1),
    y2: rawY,
  };
}

export interface ValueGraphViewportBounds {
  readonly minVal: number;
  readonly maxVal: number;
}

/** Compute vertical value bounds for visible curves (or normalized `[0, 1]` display). */
export function computeValueGraphBounds(
  curves: readonly ValueGraphCurveTrack[],
  options: { readonly normalize?: boolean; readonly onlyTimesByCurve?: ReadonlyMap<string, ReadonlySet<number>> } = {},
): ValueGraphViewportBounds {
  if (options.normalize) {
    return { minVal: -0.1, maxVal: 1.1 };
  }
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (const curve of curves) {
    const allowedTimes = options.onlyTimesByCurve?.get(curve.curveId);
    for (const key of curve.track.keys) {
      if (allowedTimes && !allowedTimes.has(key.timeMs)) continue;
      if (key.value < minVal) minVal = key.value;
      if (key.value > maxVal) maxVal = key.value;
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    return { minVal: -10, maxVal: 10 };
  }
  const span = maxVal - minVal;
  const padding = span > 1e-6 ? span * 0.15 : Math.max(1, Math.abs(minVal) * 0.25);
  return { minVal: minVal - padding, maxVal: maxVal + padding };
}

/** Per-curve min/max used strictly for read-only normalized display comparison. */
export function computeCurveLocalRange(
  track: Pick<AnimationTrack, 'keys'>,
): { readonly min: number; readonly max: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const key of track.keys) {
    if (key.value < min) min = key.value;
    if (key.value > max) max = key.value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 };
  if (Math.abs(max - min) <= 1e-9) return { min: min - 1, max: max + 1 };
  return { min, max };
}

export function normalizeDisplayValue(
  value: number,
  range: { readonly min: number; readonly max: number },
): number {
  const span = range.max - range.min;
  return span > 1e-9 ? (value - range.min) / span : 0.5;
}

export function valueToGraphY(
  value: number,
  bounds: ValueGraphViewportBounds,
  heightPx: number,
  padPx = 14,
): number {
  const usable = Math.max(1, heightPx - padPx * 2);
  const span = Math.max(1e-6, bounds.maxVal - bounds.minVal);
  const ratio = (value - bounds.minVal) / span;
  return padPx + (1 - ratio) * usable;
}

export function graphYToValue(
  yPx: number,
  bounds: ValueGraphViewportBounds,
  heightPx: number,
  padPx = 14,
): number {
  const usable = Math.max(1, heightPx - padPx * 2);
  const span = Math.max(1e-6, bounds.maxVal - bounds.minVal);
  const ratio = 1 - (yPx - padPx) / usable;
  return bounds.minVal + ratio * span;
}

export function generateValueGridTicks(
  bounds: ValueGraphViewportBounds,
  maxTicks = 6,
): number[] {
  const span = bounds.maxVal - bounds.minVal;
  if (!Number.isFinite(span) || span <= 0) return [0];
  const rawStep = span / Math.max(2, maxTicks);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = niceNorm * mag;
  const start = Math.ceil(bounds.minVal / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= bounds.maxVal + step * 0.001 && ticks.length < 24; v += step) {
    ticks.push(Math.abs(v) < 1e-9 ? 0 : Number(v.toPrecision(6)));
  }
  return ticks;
}
