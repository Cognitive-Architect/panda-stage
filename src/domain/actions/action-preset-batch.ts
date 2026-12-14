import { evaluateAnimationEase, sliceAnimationCurve } from '../evaluate-animation-core';
import { evaluateLayerPreTrackState, evaluateShotAtTime } from '../evaluate-shot-at-time';
import { invertAffineMatrix } from '../../shared/affine-matrix';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer, Project, Shot, TimelineEvent } from '../models';
import type { ScopedLayerAddress } from '../services/SemanticSelectionService';
import { ShotService } from '../services/ShotService';
import { validatePresetApplication } from '../validators/timelineEventValidator';
import { ACTION_PRESET_BY_ID, type ActionPresetId } from './ActionPreset';
import { applyPresetEvents } from './applyPresetEvents';
import { createPresetEvents, propertyOfType, type CreatePresetEventsParams } from './createPresetEvents';

export interface ActionPresetBatchInput {
  shotId: string;
  layerIds: readonly string[];
  presetId: ActionPresetId;
  params?: CreatePresetEventsParams;
  /** Optional per-target stagger interval in ms (`startMs + index * staggerMs`, Q20). */
  staggerMs?: number;
  conflict?: 'preserve' | 'replace';
  extendShot?: boolean;
}

export interface ActionPresetBatchSkip {
  layerId: string;
  name: string;
  code: 'missing' | 'locked' | 'incompatible' | 'conflict';
  reason: string;
}

interface ActionPresetBatchSummary {
  eventIds: readonly string[];
  appliedLayerIds: readonly string[];
  skipped: readonly ActionPresetBatchSkip[];
}

export type ActionPresetBatchTransform =
  | (ActionPresetBatchSummary & { ok: true; project: Project; label: string })
  | (ActionPresetBatchSummary & { ok: false; errors: string[]; requiredDurationMs?: number });

type PresetEvent = Extract<TimelineEvent, { type: 'move' | 'shake' | 'scale' | 'opacity' | 'expression' }>;
type RestoreEvent = Exclude<PresetEvent, { type: 'shake' }>;

function hasRootTrackConflict(layer: Layer, property: string, start: number, end: number): boolean {
  return layer.shotMotion?.tracks.some(({ target, property: key, keys }) =>
    target.kind === 'layer' && target.layerId === layer.id &&
    (property === 'position' && (key === 'transform.offsetX' || key === 'transform.offsetY') ||
      property === 'scale' && (key === 'transform.scaleX' || key === 'transform.scaleY')) &&
    keys.some((frame, index) => {
      const next = keys[index + 1];
      return (frame.timeMs >= start && frame.timeMs < end) ||
        Boolean(next && (frame.interpolationToNext !== 'step' || frame.curveToNext?.bezier) &&
          frame.value !== next.value && frame.timeMs < end && next.timeMs > start);
    }),
  ) ?? false;
}

function eventConflicts(event: TimelineEvent, layerId: string, property: string, start: number, end: number): event is PresetEvent {
  if (event.layerId !== layerId || propertyOfType(event.type) !== property || event.startMs >= end) {
    return false;
  }
  // A point at the first frame belongs to the replacement window.
  return (event.startMs === event.endMs ? event.startMs >= start : event.endMs > start) ||
    (event.type === 'shake' && event.endMs === start);
}

function sliceLegacyEvent(
  event: PresetEvent,
  startMs: number,
  endMs: number,
  id: string,
): PresetEvent | undefined {
  const span = Math.max(1, event.endMs - event.startMs);
  const s = (startMs - event.startMs) / span;
  const t = (endMs - event.startMs) / span;
  const timing = { id, startMs, endMs };
  const interpolate = (start: number, end: number, progress: number) => start + (end - start) * progress;
  switch (event.type) {
    case 'expression':
      return { ...event, ...timing };
    case 'shake':
      // A moved start would reset the sine phase. Only a full cycle is an
      // exact representable cut with the existing native Shake event.
      if (Math.abs(s * span / 1000 * event.frequencyHz - Math.round(s * span / 1000 * event.frequencyHz)) > 1e-10) {
        return undefined;
      }
      return { ...event, ...timing };
    case 'opacity':
      return {
        ...event, ...timing,
        from: interpolate(event.from, event.to, evaluateAnimationEase(s, event.easing, event.curveToNext)),
        to: interpolate(event.from, event.to, evaluateAnimationEase(t, event.easing, event.curveToNext)),
        curveToNext: sliceAnimationCurve(event.curveToNext, s, t),
      };
    case 'move':
    case 'scale':
      // The persisted Move/Scale easing field has no arbitrary curve window.
      // A cropped quadratic side can be represented exactly as linear only
      // when the original was already linear or had no change.
      if (event.easing !== 'linear' && (event.from.x !== event.to.x || event.from.y !== event.to.y)) return undefined;
      return {
        ...event, ...timing,
        from: { x: interpolate(event.from.x, event.to.x, s), y: interpolate(event.from.y, event.to.y, s) },
        to: { x: interpolate(event.from.x, event.to.x, t), y: interpolate(event.from.y, event.to.y, t) },
      };
  }
}

function restorePreviousPose(
  eventType: RestoreEvent['type'],
  project: Project,
  shot: Shot,
  layer: Layer,
  endMs: number,
): TimelineEvent | undefined {
  const end = evaluateLayerPreTrackState(shot, layer, endMs, project);
  const timing = { id: crypto.randomUUID(), layerId: layer.id, startMs: endMs, endMs };
  switch (eventType) {
    case 'move': return { ...timing, type: 'move', from: end.motion.mainPosition, to: end.motion.mainPosition, easing: 'linear' };
    case 'scale': {
      const scale = { x: end.scaleX, y: end.scaleY };
      return { ...timing, type: 'scale', from: scale, to: scale, easing: 'linear' };
    }
    case 'opacity': return { ...timing, type: 'opacity', from: end.opacity, to: end.opacity, easing: 'linear' };
    case 'expression':
      return end.currentExpressionId
        ? { ...timing, type: 'expression', expressionId: end.currentExpressionId }
        : undefined;
  }
}

function replaceLegacyEvents(
  project: Project, shot: Shot, layer: Layer, event: PresetEvent, overlaps: readonly PresetEvent[],
): TimelineEvent[] | undefined {
  const { startMs, endMs } = event;
  const replaced = new Set(overlaps.map(({ id }) => id));
  const property = propertyOfType(event.type);
  const unaffected = shot.timelineEvents.filter(({ id }) => !replaced.has(id));
  const holdEvents = shot.timelineEvents.filter((old) => old.layerId === layer.id &&
    old.type !== 'shake' && propertyOfType(old.type) === property);
  // Restarting an earlier hidden event at the same timestamp as its later
  // overriding event could reverse their stable priority. Do not rewrite it.
  if (overlaps.some((old) => old.type !== 'shake' && old.endMs > endMs &&
    holdEvents.some((other) => other.id !== old.id && other.startMs <= endMs &&
      (other.startMs > old.startMs || other.startMs === old.startMs && other.id.localeCompare(old.id) > 0)))) {
    return undefined;
  }
  for (const old of overlaps) {
    if (old.startMs < startMs) {
      const left = sliceLegacyEvent(old, old.startMs, startMs, old.id);
      if (!left) return undefined;
      // Shake remains inclusive at its right edge; that one frame belongs
      // to the edited range when it starts exactly at our first timestamp.
      unaffected.push(left.type !== 'shake' ? left : { ...left, endMs: startMs - 1 });
    }
    if (old.endMs > endMs || old.type === 'shake' && old.endMs === endMs) {
      const right = sliceLegacyEvent(old, endMs, old.endMs,
        old.startMs < startMs ? crypto.randomUUID() : old.id);
      if (!right) return undefined;
      unaffected.push(right);
    }
  }

  // A legacy event holds its terminal state. A replacement must not turn an
  // interval edit into a change for all subsequent time. A retained event
  // starting at the boundary already owns that state.
  if (event.type !== 'shake' && !unaffected.some((other) =>
    other.layerId === layer.id && other.startMs === endMs &&
    propertyOfType(other.type) === property && other.type !== 'shake'
  )) {
    const restore = restorePreviousPose(event.type, project, shot, layer, endMs);
    if (!restore) return undefined;
    unaffected.push(restore);
  }
  if (event.type === 'shake' && overlaps.some((old) => old.type === 'move') &&
      !unaffected.some((other) => other.type === 'move' && other.layerId === layer.id && other.startMs === endMs)) {
    unaffected.push(restorePreviousPose('move', project, shot, layer, endMs)!);
  }
  return unaffected;
}

function moveToLayerCoordinates(
  project: Project, shot: Shot, layer: Layer, event: Extract<PresetEvent, { type: 'move' }>,
  params: CreatePresetEventsParams,
): PresetEvent {
  const evaluated = evaluateShotAtTime(shot, event.endMs, project).layers.find(({ id }) => id === layer.id);
  if (!evaluated || evaluated.parentSpaceUnavailable) throw new Error('无法解析图层的舞台坐标。');
  const world = evaluatedLayerWorldMatrix(evaluated);
  const prior = evaluateLayerPreTrackState(shot, layer, event.endMs, project).motion.mainPosition;
  const worldDelta = {
    x: params.targetX === undefined ? 0 : Math.min(project.width, Math.max(0, params.targetX)) - world.tx,
    y: params.targetY === undefined ? 0 : Math.min(project.height, Math.max(0, params.targetY)) - world.ty,
  };
  const inverse = evaluated.parentSpace && invertAffineMatrix(evaluated.parentSpace);
  if (evaluated.parentSpace && !inverse) throw new Error('父级变换不可逆，无法应用舞台坐标。');
  const to = inverse
    ? { x: prior.x + inverse.a * worldDelta.x + inverse.c * worldDelta.y,
      y: prior.y + inverse.b * worldDelta.x + inverse.d * worldDelta.y }
    : { x: prior.x + worldDelta.x, y: prior.y + worldDelta.y };
  return { ...event, to };
}

function isNoOp(event: PresetEvent, shot: Shot, layer: Layer, project: Project): boolean {
  const state = evaluateLayerPreTrackState(shot, layer, event.startMs, project);
  switch (event.type) {
    case 'shake': return event.amplitudeX === 0 && event.amplitudeY === 0;
    case 'move': return event.from.x === event.to.x && event.from.y === event.to.y;
    case 'scale': return event.from.x === event.to.x && event.from.y === event.to.y;
    case 'opacity': return state.opacity === event.from && event.from === event.to;
    case 'expression': return state.currentExpressionId === event.expressionId;
  }
}

function orderMoveTargets(shot: Shot, layerIds: readonly string[], endMs: number): string[] {
  const pending = new Set(layerIds);
  const layers = new Map(shot.layers.map((layer) => [layer.id, layer]));
  const order: string[] = [];
  const append = (id: string) => {
    if (!pending.delete(id)) return;
    let layer = layers.get(id);
    const seen = new Set<string>([id]);
    while (layer) {
      const parentId = resolveLayerParentBindingAtTime(layer, endMs).parentLayerId;
      if (!parentId || seen.has(parentId)) break;
      seen.add(parentId);
      append(parentId);
      layer = layers.get(parentId);
    }
    order.push(id);
  };
  for (const id of layerIds) append(id);
  return order;
}

/** Same immutable candidate serves both explicit GUI preview and one batch edit. */
export function transformActionPresetBatchApplication(
  project: Project,
  input: ActionPresetBatchInput,
): ActionPresetBatchTransform {
  const shot = project.shots.find(({ id }) => id === input.shotId);
  const skipped: ActionPresetBatchSkip[] = [];
  const failure = (errors: string[], requiredDurationMs?: number): ActionPresetBatchTransform => ({
    ok: false, eventIds: [], appliedLayerIds: [], skipped, errors,
    ...(requiredDurationMs !== undefined ? { requiredDurationMs } : {}),
  });
  if (!shot) return failure(['当前镜头已不存在。']);
  const preset = ACTION_PRESET_BY_ID[input.presetId];
  const startMs = Math.round(input.params?.startMs ?? 0);
  const durationMs = Math.round(input.params?.durationMs ?? preset.defaultDurationMs);
  const staggerMs = Math.round(input.staggerMs ?? 0);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(durationMs) || !Number.isSafeInteger(staggerMs) || startMs < 0 || durationMs <= 0 || staggerMs < 0) {
    return failure(['请使用合法的动作起点、正时长与非负错峰间隔。']);
  }
  const uniqueLayerIds = [...new Set(input.layerIds)];
  if (!uniqueLayerIds.length) return failure(['请选择要应用动作的图层。']);
  const slotIndexByLayerId = new Map(uniqueLayerIds.map((id, index) => [id, index]));
  const maxEndMs = startMs + Math.max(0, uniqueLayerIds.length - 1) * staggerMs + durationMs;
  if (maxEndMs > shot.durationMs && !input.extendShot) {
    return failure([`动作到 ${maxEndMs}ms 结束，请调整时间或明确延长镜头。`], maxEndMs);
  }
  let working = project;
  if (maxEndMs > shot.durationMs) {
    try {
      working = new ShotService().setDuration(project, shot.id, maxEndMs);
    } catch (error) {
      return failure([error instanceof Error ? error.message : '无法延长镜头。']);
    }
  }
  const baseShot = working.shots.find(({ id }) => id === shot.id)!;
  const property = propertyOfType(preset.eventType);
  const newEvents: TimelineEvent[] = [];
  let retained = baseShot.timelineEvents;
  const failLayer = (layerId: string, name: string, code: ActionPresetBatchSkip['code'], reason: string) =>
    skipped.push({ layerId, name, code, reason });
  const targetOrder = input.presetId === 'move-to'
    ? orderMoveTargets(baseShot, uniqueLayerIds, maxEndMs) : uniqueLayerIds;
  for (const layerId of targetOrder) {
    const slotIndex = slotIndexByLayerId.get(layerId) ?? 0;
    const targetStartMs = startMs + slotIndex * staggerMs;
    const targetEndMs = targetStartMs + durationMs;
    const params = { ...input.params, startMs: targetStartMs, durationMs };
    const layer = baseShot.layers.find(({ id }) => id === layerId);
    if (!layer) {
      failLayer(layerId, '已删除图层', 'missing', '图层已不存在。');
      continue;
    }
    if (layer.locked) {
      failLayer(layerId, layer.name, 'locked', '图层已锁定。');
      continue;
    }
    if (layerId === baseShot.backgroundLayerId) {
      failLayer(layerId, layer.name, 'incompatible', '背景图层不能应用动作预设。');
      continue;
    }
    if (hasRootTrackConflict(layer, property, targetStartMs, targetEndMs)) {
      failLayer(layerId, layer.name, 'conflict', '区间内有同属性运动轨道，请调整时间或在时间轴编辑原轨道。');
      continue;
    }
    const overlaps = baseShot.timelineEvents.filter((event) => eventConflicts(event, layerId, property, targetStartMs, targetEndMs));
    if (overlaps.length && input.conflict !== 'replace') {
      failLayer(layerId, layer.name, 'conflict', '已保留同属性动作；可改时或明确替换本区间。');
      continue;
    }
    try {
      let event = createPresetEvents(working, shot.id, layerId, input.presetId, params, { useLayerBasis: true })[0] as PresetEvent;
      if (input.presetId === 'move-to' && event.type === 'move') {
        // Compute the world endpoint in the candidate parent's space if
        // that ancestor was also selected. The source basis stays untouched.
        const spaceShot = newEvents.length ? { ...baseShot, timelineEvents: [...retained, ...newEvents] } : baseShot;
        event = moveToLayerCoordinates(working, spaceShot, layer, event, params);
      }
      if (!overlaps.length && isNoOp(event, baseShot, layer, working)) {
        failLayer(layerId, layer.name, 'incompatible', '动作不会改变当前状态。');
        continue;
      }
      const validation = validatePresetApplication(working, shot.id, layerId, [event]);
      if (!validation.ok) {
        failLayer(layerId, layer.name, 'incompatible', validation.errors.join(' '));
        continue;
      }
      if (overlaps.length) {
        const withoutConflicts = replaceLegacyEvents(working, { ...baseShot, timelineEvents: retained }, layer, event, overlaps);
        if (!withoutConflicts) {
          failLayer(layerId, layer.name, 'conflict', '无法无损保留区间外的动作，请调整起点或时长。');
          continue;
        }
        retained = withoutConflicts;
      }
      newEvents.push(event);
    } catch (error) {
      failLayer(layerId, layer.name, 'incompatible', error instanceof Error ? error.message : '无法生成动作。');
    }
  }
  if (!newEvents.length) return failure(skipped.length ? skipped.map(({ name, reason }) => `${name}：${reason}`) : ['没有可应用的动作。']);

  try {
    return {
      ok: true,
      project: applyPresetEvents({
        ...working,
        shots: working.shots.map((candidate) => candidate.id === shot.id
          ? { ...candidate, timelineEvents: retained } : candidate),
      }, shot.id, newEvents),
      label: `应用动作预设：${preset.label}`,
      eventIds: newEvents.map(({ id }) => id),
      appliedLayerIds: newEvents.map(({ layerId }) => layerId),
      skipped,
    };
  } catch (error) {
    return failure([error instanceof Error ? error.message : '无法保存动作。']);
  }
}

export interface ScopedActionPresetBatchInput {
  readonly targets: readonly ScopedLayerAddress[];
  readonly presetId: ActionPresetId;
  readonly params?: CreatePresetEventsParams;
  readonly staggerMs?: number;
  readonly conflict?: 'preserve' | 'replace';
  readonly extendShot?: boolean;
}

export type ScopedActionPresetBatchResult =
  | {
      readonly ok: true;
      readonly project: Project;
      readonly label: string;
      readonly appliedTargets: readonly ScopedLayerAddress[];
      readonly eventIds: readonly string[];
      readonly failedShots: readonly { readonly shotId: string; readonly errors: readonly string[] }[];
      readonly skipped: readonly (ActionPresetBatchSkip & { readonly shotId: string })[];
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      readonly skipped: readonly (ActionPresetBatchSkip & { readonly shotId: string })[];
    };

/**
 * Q20/Q23: Applies an action preset across explicit multi-shot `{ shotId, layerId }`
 * targets on ONE candidate Project so cross-shot batch action commits in one History entry.
 */
export function transformScopedActionPresetBatch(
  project: Project,
  input: ScopedActionPresetBatchInput,
): ScopedActionPresetBatchResult {
  if (input.targets.length === 0) {
    return { ok: false, errors: ['请选择要应用动作的目标图层。'], skipped: [] };
  }
  const byShot = new Map<string, string[]>();
  for (const target of input.targets) {
    const list = byShot.get(target.shotId) ?? [];
    if (!list.includes(target.layerId)) list.push(target.layerId);
    byShot.set(target.shotId, list);
  }

  let working = project;
  const appliedTargets: ScopedLayerAddress[] = [];
  const eventIds: string[] = [];
  const skipped: Array<ActionPresetBatchSkip & { readonly shotId: string }> = [];
  const errors: string[] = [];
  const failedShots: Array<{ shotId: string; errors: readonly string[] }> = [];

  for (const [shotId, layerIds] of byShot.entries()) {
    const result = transformActionPresetBatchApplication(working, {
      shotId,
      layerIds,
      presetId: input.presetId,
      params: input.params,
      staggerMs: input.staggerMs,
      conflict: input.conflict,
      extendShot: input.extendShot,
    });
    for (const skip of result.skipped) {
      skipped.push({ ...skip, shotId });
    }
    if (result.ok) {
      working = result.project;
      for (const layerId of result.appliedLayerIds) {
        appliedTargets.push({ shotId, layerId });
      }
      eventIds.push(...result.eventIds);
    } else {
      errors.push(...result.errors);
      failedShots.push({ shotId, errors: result.errors });
    }
  }

  if (appliedTargets.length === 0) {
    return {
      ok: false,
      errors: errors.length > 0 ? errors : ['没有可应用的动作目标。'],
      skipped,
    };
  }

  return {
    ok: true,
    project: working,
    label: `跨镜头应用动作预设：${ACTION_PRESET_BY_ID[input.presetId].label}`,
    appliedTargets,
    eventIds,
    failedShots,
    skipped,
  };
}
