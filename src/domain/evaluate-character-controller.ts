import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from './constants';
import {
  evaluateAnimationTrackAtTime,
  type EvaluatedAnimationValue,
} from './evaluate-animation-core';
import type {
  AdaptivePartsCharacter,
  AnimationProperty,
  AnimationTargetRef,
  CharacterControllerDefinition,
  CharacterControllerPoseSample,
  Layer,
} from './models';

export interface EvaluatedControllerPose {
  readonly values: readonly EvaluatedAnimationValue[];
  readonly expressionId?: string;
}

function clampAxis(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampProperty(property: AnimationProperty, value: number): number {
  if (property === 'transform.scaleX' || property === 'transform.scaleY') {
    return Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, value));
  }
  if (property === 'appearance.opacity') {
    return Math.min(1, Math.max(0, value));
  }
  if (property === 'appearance.visible') {
    return value >= 0.5 ? 1 : 0;
  }
  return value;
}

function valueKey(target: AnimationTargetRef, property: AnimationProperty): string {
  if (target.kind === 'character-part') return `part:${target.partId}:${property}`;
  if (target.kind === 'character-bone') return `bone:${target.boneId}:${property}`;
  if (target.kind === 'character-node') return `node:${target.nodeId}:${property}`;
  return `layer:${target.layerId}:${property}`;
}

function extractSampleChannelMap(
  layerId: string,
  sample: CharacterControllerPoseSample,
): Map<string, EvaluatedAnimationValue> {
  const map = new Map<string, EvaluatedAnimationValue>();

  if (sample.parts) {
    for (const [partId, channels] of Object.entries(sample.parts)) {
      const target: AnimationTargetRef = { kind: 'character-part', layerId, partId };
      if (channels.offsetX !== undefined) {
        map.set(valueKey(target, 'transform.offsetX'), { target, property: 'transform.offsetX', value: channels.offsetX });
      }
      if (channels.offsetY !== undefined) {
        map.set(valueKey(target, 'transform.offsetY'), { target, property: 'transform.offsetY', value: channels.offsetY });
      }
      if (channels.rotationDeg !== undefined) {
        map.set(valueKey(target, 'transform.rotationDeg'), { target, property: 'transform.rotationDeg', value: channels.rotationDeg });
      }
      if (channels.scaleX !== undefined) {
        map.set(valueKey(target, 'transform.scaleX'), { target, property: 'transform.scaleX', value: channels.scaleX });
      }
      if (channels.scaleY !== undefined) {
        map.set(valueKey(target, 'transform.scaleY'), { target, property: 'transform.scaleY', value: channels.scaleY });
      }
      if (channels.opacity !== undefined) {
        map.set(valueKey(target, 'appearance.opacity'), { target, property: 'appearance.opacity', value: channels.opacity });
      }
      if (channels.visible !== undefined) {
        map.set(valueKey(target, 'appearance.visible'), { target, property: 'appearance.visible', value: channels.visible ? 1 : 0 });
      }
    }
  }

  if (sample.bones) {
    for (const [boneId, channels] of Object.entries(sample.bones)) {
      const target: AnimationTargetRef = { kind: 'character-bone', layerId, boneId };
      if (channels.rotationDeg !== undefined) {
        map.set(valueKey(target, 'transform.rotationDeg'), { target, property: 'transform.rotationDeg', value: channels.rotationDeg });
      }
      if (channels.offsetX !== undefined) {
        map.set(valueKey(target, 'transform.offsetX'), { target, property: 'transform.offsetX', value: channels.offsetX });
      }
      if (channels.offsetY !== undefined) {
        map.set(valueKey(target, 'transform.offsetY'), { target, property: 'transform.offsetY', value: channels.offsetY });
      }
      if (channels.scaleX !== undefined) {
        map.set(valueKey(target, 'transform.scaleX'), { target, property: 'transform.scaleX', value: channels.scaleX });
      }
      if (channels.scaleY !== undefined) {
        map.set(valueKey(target, 'transform.scaleY'), { target, property: 'transform.scaleY', value: channels.scaleY });
      }
    }
  }

  return map;
}

/**
 * Evaluates a controller's active `{ x, y }` value for a specific Layer instance at `timeMs`.
 * Keyframed `controllerTracks` take priority over static `controllerValues`, falling back to
 * controller axis defaults.
 */
export function evaluateControllerValueAtTime(
  controller: CharacterControllerDefinition,
  layer: Pick<Layer, 'controllerValues' | 'controllerTracks'>,
  timeMs: number,
): { readonly x: number; readonly y?: number } {
  const xTrack = layer.controllerTracks?.find(
    (track) => track.controllerId === controller.id && track.axis === 'x',
  );
  const baseVal = layer.controllerValues?.[controller.id];
  const rawX = xTrack
    ? evaluateAnimationTrackAtTime(xTrack, timeMs)
    : baseVal?.x ?? controller.xRange.defaultValue;
  const x = clampAxis(rawX, controller.xRange.min, controller.xRange.max);

  if (controller.dimension === '2d' && controller.yRange) {
    const yTrack = layer.controllerTracks?.find(
      (track) => track.controllerId === controller.id && track.axis === 'y',
    );
    const rawY = yTrack
      ? evaluateAnimationTrackAtTime(yTrack, timeMs)
      : baseVal?.y ?? controller.yRange.defaultValue;
    const y = clampAxis(rawY, controller.yRange.min, controller.yRange.max);
    return { x, y };
  }

  return { x };
}

/**
 * Computes sample weights for 1D piecewise-linear or 2D bilinear (with clean
 * inverse-distance fallback on irregular grids) pose interpolation.
 */
function computeControllerSampleWeights(
  controller: CharacterControllerDefinition,
  value: { readonly x: number; readonly y?: number },
): readonly { readonly sample: CharacterControllerPoseSample; readonly weight: number }[] {
  const samples = controller.samples;
  if (samples.length === 0) return [];
  if (samples.length === 1) return [{ sample: samples[0]!, weight: 1 }];

  if (controller.dimension === '1d') {
    const sorted = [...samples].sort((a, b) => a.x - b.x);
    const x = value.x;
    if (x <= sorted[0]!.x) return [{ sample: sorted[0]!, weight: 1 }];
    const last = sorted[sorted.length - 1]!;
    if (x >= last.x) return [{ sample: last, weight: 1 }];
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const left = sorted[i]!;
      const right = sorted[i + 1]!;
      if (x >= left.x && x <= right.x) {
        const span = right.x - left.x;
        if (span <= 1e-9) return [{ sample: right, weight: 1 }];
        const t = (x - left.x) / span;
        return [
          { sample: left, weight: 1 - t },
          { sample: right, weight: t },
        ];
      }
    }
    return [{ sample: last, weight: 1 }];
  }

  // 2D bilinear interpolation on regular grid when 4 bracketing corners exist
  const x = value.x;
  const y = value.y ?? controller.yRange?.defaultValue ?? 0;
  const xs = [...new Set(samples.map((s) => s.x))].sort((a, b) => a - b);
  const ys = [...new Set(samples.map((s) => s.y ?? 0))].sort((a, b) => a - b);

  const findBracket = (coords: readonly number[], v: number): [number, number] => {
    if (coords.length === 1) return [coords[0]!, coords[0]!];
    if (v <= coords[0]!) return [coords[0]!, coords[0]!];
    const last = coords[coords.length - 1]!;
    if (v >= last) return [last, last];
    for (let i = 0; i < coords.length - 1; i += 1) {
      if (v >= coords[i]! && v <= coords[i + 1]!) {
        return [coords[i]!, coords[i + 1]!];
      }
    }
    return [last, last];
  };

  const [x0, x1] = findBracket(xs, x);
  const [y0, y1] = findBracket(ys, y);

  const findSample = (sx: number, sy: number) =>
    samples.find((s) => Math.abs(s.x - sx) < 1e-6 && Math.abs((s.y ?? 0) - sy) < 1e-6);

  const q00 = findSample(x0, y0);
  const q10 = findSample(x1, y0);
  const q01 = findSample(x0, y1);
  const q11 = findSample(x1, y1);

  if (q00 && q10 && q01 && q11) {
    const tx = x1 > x0 ? (x - x0) / (x1 - x0) : 0;
    const ty = y1 > y0 ? (y - y0) / (y1 - y0) : 0;
    const raw: Array<{ sample: CharacterControllerPoseSample; weight: number }> = [
      { sample: q00, weight: (1 - tx) * (1 - ty) },
      { sample: q10, weight: tx * (1 - ty) },
      { sample: q01, weight: (1 - tx) * ty },
      { sample: q11, weight: tx * ty },
    ];
    // Consolidate duplicate corners when x0===x1 or y0===y1
    const consolidated = new Map<string, { sample: CharacterControllerPoseSample; weight: number }>();
    for (const entry of raw) {
      if (entry.weight <= 0) continue;
      const existing = consolidated.get(entry.sample.id);
      if (existing) existing.weight += entry.weight;
      else consolidated.set(entry.sample.id, { ...entry });
    }
    return [...consolidated.values()];
  }

  // Sparse 2D fallback: exact hit or inverse-distance weighting
  let totalWeight = 0;
  const weighted: Array<{ sample: CharacterControllerPoseSample; weight: number }> = [];
  for (const sample of samples) {
    const dx = x - sample.x;
    const dy = y - (sample.y ?? 0);
    const distSq = dx * dx + dy * dy;
    if (distSq < 1e-9) return [{ sample, weight: 1 }];
    const w = 1 / distSq;
    totalWeight += w;
    weighted.push({ sample, weight: w });
  }
  return weighted.map((entry) => ({ sample: entry.sample, weight: entry.weight / totalWeight }));
}

/**
 * Interpolates a single Controller definition at `value` into formal
 * `EvaluatedAnimationValue[]` and discrete `expressionId`.
 * Missing targets in a sample are NOT treated as 0; only samples defining a channel
 * contribute proportionally to that channel.
 */
export function interpolateControllerPose(
  controller: CharacterControllerDefinition,
  layerId: string,
  value: { readonly x: number; readonly y?: number },
): EvaluatedControllerPose {
  const weights = computeControllerSampleWeights(controller, value);
  if (weights.length === 0) return { values: [] };

  // Dominant sample for discrete switching (`expressionId` and `appearance.visible`)
  let dominant = weights[0]!;
  for (const entry of weights) {
    if (entry.weight > dominant.weight) dominant = entry;
  }

  const channelAccum = new Map<
    string,
    { target: AnimationTargetRef; property: AnimationProperty; sum: number; weightSum: number }
  >();

  for (const { sample, weight } of weights) {
    if (weight <= 0) continue;
    const map = extractSampleChannelMap(layerId, sample);
    for (const [key, entry] of map.entries()) {
      const existing = channelAccum.get(key);
      if (existing) {
        existing.sum += entry.value * weight;
        existing.weightSum += weight;
      } else {
        channelAccum.set(key, {
          target: entry.target,
          property: entry.property,
          sum: entry.value * weight,
          weightSum: weight,
        });
      }
    }
  }

  const dominantMap = extractSampleChannelMap(layerId, dominant.sample);
  const values: EvaluatedAnimationValue[] = [];

  for (const [key, accum] of channelAccum.entries()) {
    if (accum.property === 'appearance.visible') {
      // Discrete step switching from dominant sample!
      const domVal = dominantMap.get(key)?.value ?? (accum.sum / accum.weightSum >= 0.5 ? 1 : 0);
      values.push({
        target: accum.target,
        property: accum.property,
        value: domVal >= 0.5 ? 1 : 0,
      });
      continue;
    }
    const raw = accum.weightSum > 0 ? accum.sum / accum.weightSum : 0;
    values.push({
      target: accum.target,
      property: accum.property,
      value: clampProperty(accum.property, raw),
    });
  }

  return {
    values,
    ...(dominant.sample.expressionId ? { expressionId: dominant.sample.expressionId } : {}),
  };
}

/**
 * Q61/Q64: Single formal evaluation bridge called by `evaluateShotAtTime`.
 * Evaluates all active Character controllers for `layer` at `timeMs` (skipping any
 * baked/unbound ranges), resolves deterministic primary-controller ownership per
 * property, and yields priority to explicitly authored manual tracks so manual
 * refinements NEVER get overwritten by controllers.
 */
export function composeCharacterControllerValues(
  character: AdaptivePartsCharacter,
  layer: Layer,
  timeMs: number,
  authoredValues: readonly EvaluatedAnimationValue[],
): {
  readonly values: EvaluatedAnimationValue[];
  readonly expressionId?: string;
} {
  const controllers = character.controllers;
  if (!controllers || controllers.length === 0) {
    return { values: [...authoredValues] };
  }

  const hasAnyInstanceControl =
    Boolean(layer.controllerValues && Object.keys(layer.controllerValues).length > 0) ||
    Boolean(layer.controllerTracks && layer.controllerTracks.length > 0);
  if (!hasAnyInstanceControl) {
    return { values: [...authoredValues] };
  }

  // Track explicitly authored target+property channels so manual tracks win (Q64).
  // R006: Distinguish locally baked tracks from global manual tracks! If a track ONLY
  // has keys inside a controller's `controllerUnboundRanges` (plus the schema-required
  // 0ms base key when 0ms is not explicitly inside a manual region), the controller
  // MUST keep driving that channel outside its unbound/baked ranges!
  const authoredTrackByKey = new Map<string, readonly { readonly timeMs: number }[]>();
  for (const track of layer.shotMotion?.tracks ?? []) {
    authoredTrackByKey.set(valueKey(track.target, track.property), track.keys);
  }
  const authoredByKey = new Map<string, EvaluatedAnimationValue>(
    authoredValues.map((entry) => [valueKey(entry.target, entry.property), entry]),
  );

  // Deterministic controller order: higher priority wins (single primary driver per property)
  const orderedControllers = [...controllers].sort(
    (left, right) => (right.priority ?? 0) - (left.priority ?? 0),
  );

  const drivenByKey = new Map<string, EvaluatedAnimationValue>();
  const overriddenAuthoredKeys = new Set<string>();
  let expressionId: string | undefined;

  for (const controller of orderedControllers) {
    const controllerUnboundRanges = (layer.controllerUnboundRanges ?? []).filter(
      (range) => range.controllerId === controller.id,
    );
    // Check if this controller is explicitly baked/unbound at `timeMs` (Q65)
    const isUnbound = controllerUnboundRanges.some(
      (range) => timeMs >= range.startMs && timeMs <= range.endMs,
    );
    if (isUnbound) continue;

    // Only evaluate controllers that the instance actually activated (value or track)
    const isDrivenOnInstance =
      layer.controllerValues?.[controller.id] !== undefined ||
      layer.controllerTracks?.some((track) => track.controllerId === controller.id);
    if (!isDrivenOnInstance) continue;

    const controlVal = evaluateControllerValueAtTime(controller, layer, timeMs);
    const pose = interpolateControllerPose(controller, layer.id, controlVal);

    if (expressionId === undefined && pose.expressionId) {
      expressionId = pose.expressionId;
    }

    for (const entry of pose.values) {
      const key = valueKey(entry.target, entry.property);
      if (drivenByKey.has(key)) continue;

      if (authoredByKey.has(key)) {
        // Check if this channel's authored track is purely a local Bake for this controller
        // (i.e. controller has unbound ranges AND every non-zero key lies inside an unbound range).
        const trackKeys = authoredTrackByKey.get(key);
        const isPurelyLocallyBakedForController =
          controllerUnboundRanges.length > 0 &&
          trackKeys !== undefined &&
          trackKeys.some((k) =>
            controllerUnboundRanges.some((r) => k.timeMs >= r.startMs && k.timeMs <= r.endMs),
          ) &&
          trackKeys.every(
            (k) =>
              k.timeMs === 0 ||
              controllerUnboundRanges.some((r) => k.timeMs >= r.startMs && k.timeMs <= r.endMs),
          );
        if (!isPurelyLocallyBakedForController) {
          // True manual track retains priority (Q64)
          continue;
        }
        // Outside the baked/unbound range, live controller still drives cleanly!
        overriddenAuthoredKeys.add(key);
      }

      drivenByKey.set(key, entry);
    }
  }

  if (drivenByKey.size === 0 && expressionId === undefined) {
    return { values: [...authoredValues] };
  }

  const keptAuthored =
    overriddenAuthoredKeys.size === 0
      ? authoredValues
      : authoredValues.filter(
          (entry) => !overriddenAuthoredKeys.has(valueKey(entry.target, entry.property)),
        );

  return {
    values: [...keptAuthored, ...drivenByKey.values()],
    ...(expressionId ? { expressionId } : {}),
  };
}
