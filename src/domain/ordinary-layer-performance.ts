import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { ProjectSchema, type Project } from './models/project';
import { assertShotEditable } from './models/shotFinal';
import { assertUnchangedParticleDriverClocks } from './models/particleEmitter';
import { OrdinaryPopShakeRecordSchema, SecondShakeReceiptSchema, type OrdinaryLayerPopShake,
  type OrdinaryPopShakeRecord, type SecondShakeReceipt, type OrdinaryPositionComposition, type OrdinaryPositionRangeRetime,
  OrdinaryPositionGroupRetimeSchema, type OrdinaryPositionGroupRetime, type NativeGroupMember, type NativeCameraGroup, OrdinaryTransformAmplitudeSchema, type OrdinaryTransformAmplitude } from './models/ordinaryLayerPerformance';
import { stableReceiptJson } from './scene/stable-receipt-json';
import { canInsertLayerRootMotion } from './layer-animation';
import { evaluateAnimationTrackAtExactTime, evaluateAnimationTrackAtTime } from './evaluate-animation-core';
import { evaluateLayerPreTrackState } from './evaluate-shot-at-time';
import { shotWithRetainedInterpolation } from './retained-shot-interpolation';
import { evaluateTargetMotionValues, targetTracks, type TransformAnimationMotionValues } from './animation-track-ops';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from './timeline/frame-grid';
import { resolveOccurrenceExclusiveBounds } from './services/EditorialCueRetimeService';
import { shotTakeOverrides } from './services/RehearsalChanges';
import { boundCatchDependencyIds, isNativeBoundCatch, planNativeGroupRetime, type NativeReceipt, verifyBoundCatchFinalVisibility } from './services/NativeGroupRetimeService';
export { generatedCatchMemberReceipt } from './services/NativeGroupRetimeService';
import { planEffectCueRetime } from './services/EffectCueRetimeService';
import { planClipGroupMove, applyClipGroupMove } from './services/TimelineClipGroupService';
import { resolveClipSyncPoint } from './services/EffectCueService';
import type { Shot } from './models/shot';
import { editAnimationPropertyKey, retimeAnimationPropertyRange, refineAnimationPropertyAmplitude } from './services/AnimationPropertyCurveService';

export { SecondShakeReceiptSchema } from './models/ordinaryLayerPerformance';
const property = 'transform.offsetX' as const;

function ordinaryImage(project: Project, shotId: string, layerId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const source = layer?.source;
  const asset = source?.kind === 'asset' ? project.assets.find(row => row.id === source.assetId && row.kind === 'image') : undefined;
  if (!shot || !layer || shot.backgroundLayerId === layerId || layer.locked || source?.kind !== 'asset' ||
    asset?.kind !== 'image' || !canInsertLayerRootMotion(shot, layer)) {
    throw new Error('Select an editable foreground image for this performance.');
  }
  const track = targetTracks(layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId }).find(row => row.property === property);
  const sourceDigest = bytesToHex(sha256(stableReceiptJson([source, asset.relativePath, asset.sha256, asset.width, asset.height])));
  return { shot, layer, track, assetId: source.assetId, sourceDigest };
}

function shakeFramesAt(startFrame: number, duration: number) {
  return [startFrame, startFrame + Math.floor(duration / 3), startFrame + Math.floor(duration * 2 / 3), startFrame + duration] as const;
}

/** Generate editable native X keys in an unoccupied tail; never replace authored motion. */
export function planOrdinaryLayerPopShake(project: Project, shotId: string, layerId: string, input: OrdinaryLayerPopShake) {
  assertShotEditable(project, shotId);
  const { shot, track } = ordinaryImage(project, shotId, layerId);
  const start = input.startFrame;
  const entrance = start + input.waitFrames;
  const peak = entrance + input.entranceFrames;
  const firstStart = peak + input.settleFrames;
  const firstEnd = firstStart + input.shakeFrames;
  const secondStart = firstEnd + input.betweenShakesFrames;
  const secondEnd = secondStart + input.shakeFrames;
  const exitStart = secondEnd + input.holdFrames;
  const end = exitStart + input.exitFrames;
  if (frameTimeMs(end) >= shot.durationMs) throw new Error('The performance must end on a frame inside the Shot.');

  const earlier = track?.keys.at(-1);
  if (earlier && earlier.timeMs >= frameTimeMs(start)) {
    throw new Error('The image already has horizontal keys at or after the start frame. Choose a free tail or explicitly revise the authored keys.');
  }
  // Keep the exact pre-window pose even between frames. A preceding user key
  // may already provide that hold; do not rewrite its outgoing interpolation.
  let guardTimeMs = start > 0 && input.entryOffsetX !== 0 ? frameTimeMs(start - 1) : null;
  if (guardTimeMs !== null && earlier && earlier.timeMs >= guardTimeMs) {
    if (earlier.interpolationToNext !== 'step' || earlier.curveToNext) {
      throw new Error('The preceding horizontal key does not hold its value. Start one frame later to preserve the authored curve.');
    }
    guardTimeMs = null;
  }
  const baseline = earlier?.value ?? 0;
  const [, firstPositive, firstNegative] = shakeFramesAt(firstStart, input.shakeFrames);
  const [, secondPositive, secondNegative] = shakeFramesAt(secondStart, input.shakeFrames);
  const points = [
    ...(guardTimeMs === null ? [] : [[start - 1, 0] as const]),
    [start, input.entryOffsetX], [entrance, input.entryOffsetX], [peak, input.overshootOffsetX],
    [firstStart, 0], [firstPositive, input.firstShake], [firstNegative, -input.firstShake], [firstEnd, 0],
    [secondStart, 0], [secondPositive, input.secondShake], [secondNegative, -input.secondShake], [secondEnd, 0],
    [exitStart, 0], [end, input.exitOffsetX],
  ] as const;
  return {
    holdBeforeStart: guardTimeMs === null ? null : { timeMs: guardTimeMs, property },
    keys: points.map(([frame, offset]) => ({ timeMs: frameTimeMs(frame), values: { [property]: baseline + offset } })),
    phases: { wait: [start, entrance], entrance: [entrance, peak], settle: [peak, firstStart],
      firstShake: [firstStart, firstEnd], secondShake: [secondStart, secondEnd], hold: [secondEnd, exitStart], exit: [exitStart, end] },
  };
}

/** Returned from the native keys after authoring, and usable after a save and reopen. */
export function captureSecondShake(project: Project, shotId: string, layerId: string, startFrame: number, shakeFrames: number) {
  const { track, assetId } = ordinaryImage(project, shotId, layerId);
  const start = frameTimeMs(startFrame), end = frameTimeMs(startFrame + shakeFrames);
  return SecondShakeReceiptSchema.parse({
    version: 1, repeat: 2, projectId: project.id, shotId, layerId, assetId, startFrame, shakeFrames,
    keys: track?.keys.filter(key => key.timeMs >= start && key.timeMs <= end),
  });
}

/** Refuse the entire revision if a key, curve, anchor or in-window insertion was hand-edited. */
export function planSecondShakeRevision(project: Project, shotId: string, layerId: string, receipt: SecondShakeReceipt, amplitude: number) {
  assertShotEditable(project, shotId);
  const { shot, assetId, track, sourceDigest } = ordinaryImage(project, shotId, layerId);
  if (receipt.projectId !== project.id || receipt.shotId !== shotId || receipt.layerId !== layerId || receipt.assetId !== assetId) {
    throw new Error('第二抖回执不属于当前图片、图层或镜头；未替换任何关键帧。');
  }
  const saved = localOrdinaryPopShakes(project, shotId, layerId).find(row =>
    row.receipt.startFrame <= receipt.startFrame + receipt.shakeFrames && receipt.startFrame <= row.receipt.startFrame + row.receipt.shakeFrames);
  if (saved && (saved.sourceDigest !== sourceDigest || stableReceiptJson(saved.receipt) !== stableReceiptJson(receipt)))
    throw new Error('原生第二抖回执或素材已变化；请重新选择已留存的演出，不覆盖手修。');
  const [start, positive, negative, end] = shakeFramesAt(receipt.startFrame, receipt.shakeFrames)
    .map(frame => frameTimeMs(frame)) as [number, number, number, number];
  const actual = track?.keys.filter(key => key.timeMs >= start && key.timeMs <= end);
  const baseline = receipt.keys[0].value;
  if (end >= shot.durationMs || receipt.keys.some((key, index) =>
    key.timeMs !== [start, positive, negative, end][index] || key.dialogueAnchorId || key.curveToNext ||
    key.interpolationToNext !== 'linear') || receipt.keys[3].value !== baseline ||
    receipt.keys[1].value < baseline || receipt.keys[2].value > baseline) {
    throw new Error('第二抖的生成回执或区间已失效；未替换原关键帧。');
  }
  const extra = actual?.find(key => !receipt.keys.some(row => row.timeMs === key.timeMs));
  const changed = receipt.keys.find(key => stableReceiptJson(actual?.find(row => row.timeMs === key.timeMs)) !== stableReceiptJson(key));
  if (extra || changed) throw new Error('第二抖 F' + frameIndexForTimeMs((extra ?? changed)!.timeMs) +
    ' 的横向关键帧已新增、手修或不存在；未替换原关键帧。');
  const values = [baseline + amplitude, baseline - amplitude];
  if (!values.every(Number.isFinite)) throw new Error('The revised shake offsets are outside the supported numeric range.');
  return [receipt.keys[1], receipt.keys[2]].map(({ timeMs, value }, index) => ({
    timeMs, expectedValues: { [property]: value }, values: { [property]: values[index]! },
  }));
}

/** Keep source-owned records out of copied or rebound layers. */
export function localOrdinaryPopShakes(project: Project, shotId: string, layerId: string): OrdinaryPopShakeRecord[] {
  const layer = project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === layerId);
  return (layer?.ordinaryPopShakes ?? []).filter(row => row.receipt.projectId === project.id &&
    row.receipt.shotId === shotId && row.receipt.layerId === layerId);
}

function saveRecord(project: Project, shotId: string, layerId: string, record: OrdinaryPopShakeRecord) {
  const records = localOrdinaryPopShakes(project, shotId, layerId);
  const next = records.some(row => row.id === record.id) ? records.map(row => row.id === record.id ? record : row) : [...records, record];
  return ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== layerId ? layer : { ...layer, ordinaryPopShakes: next }),
  }) });
}

export function recordOrdinaryPopShake(project: Project, shotId: string, layerId: string, input: OrdinaryLayerPopShake, startFrame: number) {
  const receipt = captureSecondShake(project, shotId, layerId, startFrame, input.shakeFrames);
  const { sourceDigest } = ordinaryImage(project, shotId, layerId);
  const record = OrdinaryPopShakeRecordSchema.parse({ id: 'pop-shake:' + startFrame, input, receipt, sourceDigest });
  return { receipt, project: saveRecord(project, shotId, layerId, record) };
}

/** Shared private candidate for GUI preview and formal Agent apply. All
 * expected keys are checked before either peak can be edited. A legacy
 * externally retained receipt never becomes a new original record. */
export function applySecondShakeRevision(project: Project, shotId: string, layerId: string, receipt: SecondShakeReceipt, amplitude: number) {
  if (!Number.isFinite(amplitude) || amplitude <= 0) throw Error('第二抖幅度须为正数。');
  const keys = planSecondShakeRevision(project, shotId, layerId, receipt, amplitude);
  const revised = keys.reduce((draft, row) => editAnimationPropertyKey(draft,
    { shotId, target: { kind: 'layer', layerId }, property, keyTimeMs: row.timeMs }, { value: row.values[property] }), project);
  const nextReceipt = captureSecondShake(revised, shotId, layerId, receipt.startFrame, receipt.shakeFrames);
  const record = localOrdinaryPopShakes(project, shotId, layerId).find(row => row.receipt.startFrame === receipt.startFrame);
  const next = revised === project || !record ? revised : saveRecord(revised, shotId, layerId,
    { ...record, input: { ...record.input, secondShake: amplitude }, receipt: nextReceipt });
  return { project: next, receipt: nextReceipt, keys };
}

/** Reuse native sampling and sparse-key insertion, never reinterpret a parented,
 * procedural, masked or constrained Layer as independent ordinary motion. */
export function planOrdinaryPositionComposition(project: Project, shotId: string, layerId: string, input: OrdinaryPositionComposition) {
  assertShotEditable(project, shotId);
  const target = ordinaryImage(project, shotId, layerId);
  const first = ordinaryImage(project, shotId, input.firstLayerId);
  const second = ordinaryImage(project, shotId, input.secondLayerId);
  if (!plainOrdinaryImage(project, target, false, true) || !plainOrdinaryImage(project, first, false, true) ||
      !plainOrdinaryImage(project, second, false, true)) throw Error('Ordinary composition does not admit constrained or dependent layers.');
  const properties = ['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg', 'transform.scaleX', 'transform.scaleY'] as const;
  type Property = typeof properties[number];
  const sourceTracks = (row: typeof first) => {
    const tracks = shotWithRetainedInterpolation(row.shot).layers.find(layer => layer.id === row.layer.id)?.shotMotion?.tracks ?? [];
    if (tracks.some(track => track.target.kind !== 'layer' ||
        track.target.layerId !== row.layer.id || track.localControllerBakeId || !properties.some(property => property === track.property) ||
        track.keys.some(key => key.dialogueAnchorId)))
      throw Error('Both sources need ordinary native transform tracks without dialogue anchors or unsupported appearance channels.');
    return tracks;
  };
  const a = sourceTracks(first), b = sourceTracks(second);
  const span = input.endFrame - input.startFrame;
  const secondStart = input.secondStartFrame ?? input.startFrame, secondEnd = secondStart + span;
  const end = input.targetStartFrame + span;
  if (!Number.isSafeInteger(span) || span < 1 || span > 96 ||
      !Number.isSafeInteger(secondEnd) || !Number.isSafeInteger(end) ||
      frameTimeMs(input.endFrame) >= target.shot.durationMs || frameTimeMs(secondEnd) >= target.shot.durationMs ||
      frameTimeMs(end + 1) >= target.shot.durationMs)
    throw Error('Select bounded in-Shot ranges leaving a final guard frame.');
  const sameSource = first.layer.id === second.layer.id;
  if (sameSource && (input.secondStartFrame === undefined || !(secondStart > input.endFrame || secondEnd < input.startFrame)))
    throw Error('Two ranges on the same image must be disjoint.');
  // For the new independent range mode, require actual authored actions in
  // each selected interval instead of interpreting an arbitrary held pose.
  const rangeTracks = (tracks: typeof a, start: number, finish: number) => tracks.filter(track => {
    const selected = track.keys.filter(key => key.timeMs >= frameTimeMs(start) && key.timeMs <= frameTimeMs(finish));
    if (selected.length >= 2) {
      // A selected action is closed on its source clock: an endpoint can be
      // an authored key or lie on an independently proved constant hold.
      const held = (from: number, to: number) => {
        const previous = [...track.keys].reverse().find(key => key.timeMs <= from);
        const next = track.keys.find(key => key.timeMs >= to);
        if (!previous || !next) return !previous ? next === track.keys[0] : previous === track.keys.at(-1);
        return previous.value === next.value || (previous.interpolationToNext === 'step' && !previous.curveToNext);
      };
      const first = selected[0]!, last = selected.at(-1)!;
      if ((first.timeMs !== frameTimeMs(start) && !held(frameTimeMs(start), first.timeMs)) ||
          (last.timeMs !== frameTimeMs(finish) && !held(last.timeMs, frameTimeMs(finish))))
        throw Error('The selected action boundary intersects a changing neighboring curve; choose exact keys or a held boundary.');
      return true;
    }
    const value = evaluateAnimationTrackAtTime(track, frameTimeMs(start));
    for (let frame = start + 1; frame <= finish; frame++) {
      if (evaluateAnimationTrackAtTime(track, frameTimeMs(frame)) !== value)
        throw Error('A changing property crosses the selected range without two native keys; select its authored action explicitly.');
    }
    return false;
  });
  const explicitRanges = input.secondStartFrame !== undefined;
  const aa = explicitRanges ? rangeTracks(a, input.startFrame, input.endFrame) : a;
  const bb = explicitRanges ? rangeTracks(b, secondStart, secondEnd) : b;
  const visibilityEvents = (row: typeof first) => row.shot.timelineEvents.filter(event =>
    event.layerId === row.layer.id && event.type === 'visibility');
  const authoredVisibility = (row: typeof first, start: number, finish: number) => visibilityEvents(row).some(event =>
    event.startMs >= frameTimeMs(start) && event.startMs <= frameTimeMs(finish));
  const hasVisibilityA = authoredVisibility(first, input.startFrame, input.endFrame);
  const hasVisibilityB = authoredVisibility(second, secondStart, secondEnd);
  if ((!aa.length && !hasVisibilityA) || (!bb.length && !hasVisibilityB))
    throw Error('Each selected range needs at least two native transform keys or an authored frame-visibility switch.');
  const targetTracks = target.layer.shotMotion?.tracks ?? [];
  const sourceIsTarget = target.layer.id === first.layer.id || target.layer.id === second.layer.id;
  // A shortened Shot can still evaluate against a retained future motion key.
  // It is not an empty destination tail merely because that key is not editable.
  if (target.shot.retainedBeyondDuration?.motionKeys.some(row => row.layerId === target.layer.id))
    throw Error('The destination has retained future motion. Choose a separate empty target.');
  if ((target.layer.id === first.layer.id && input.endFrame >= input.targetStartFrame - 1) ||
      (target.layer.id === second.layer.id && secondEnd >= input.targetStartFrame - 1))
    throw Error('The destination guard and baked tail must not intersect either selected source range.');
  if (targetTracks.length) {
    if (!explicitRanges || !sourceIsTarget || input.targetStartFrame === 0 ||
        targetTracks.some(track => {
          const last = track.keys.at(-1);
          return last && (last.timeMs >= frameTimeMs(input.targetStartFrame - 1) || last.curveToNext ||
            !['linear', 'step'].includes(last.interpolationToNext));
        })) throw Error('The destination needs an empty tail after all authored keys and an independent held guard frame.');
  }
  const sample = (row: typeof first, tracks: typeof a, frame: number) =>
    evaluateTargetMotionValues(tracks, { kind: 'layer', layerId: row.layer.id }, frameTimeMs(frame));
  const originA = sample(first, aa, input.startFrame), originB = sample(second, bb, secondStart);
  const baseline = sample(target, targetTracks, Math.max(0, input.targetStartFrame - 1));
  const present = (property: Property) => aa.some(track => track.property === property) || bb.some(track => track.property === property);
  const active = properties.filter(property => present(property) ||
    ((property === 'transform.offsetX' || property === 'transform.offsetY') && !explicitRanges && !!(aa.length || bb.length)));
  const keys = Array.from({ length: span + 1 }, (_, offset) => {
    const av = sample(first, aa, input.startFrame + offset), bv = sample(second, bb, secondStart + offset);
    const values: Partial<TransformAnimationMotionValues> = {};
    for (const property of active) {
      const scale = property === 'transform.scaleX' || property === 'transform.scaleY';
      const x = scale ? av[property] / originA[property] - 1 : av[property] - originA[property];
      const y = scale ? bv[property] / originB[property] - 1 : bv[property] - originB[property];
      const delta = input.mode === 'override' ? y : input.mode === 'add' ? x + y :
        input.mode === 'blend' ? x * (1 - input.weight!) + y * input.weight! : 0;
      const result = scale ? baseline[property] * (1 + delta) : baseline[property] + delta;
      if (!Number.isFinite(result) || (scale && result <= 0)) throw Error('The chosen combination produces an invalid native transform.');
      values[property] = result;
    }
    return { timeMs: frameTimeMs(input.targetStartFrame + offset), values };
  });
  const neutral = (frame: number) => ({ timeMs: frameTimeMs(frame),
    values: Object.fromEntries(active.map(property => [property, baseline[property]])) as Partial<TransformAnimationMotionValues> });
  // Visibility is a native point-event channel, not a numeric transform.
  // The exact authored frame clock (including floored export samples) is
  // shared with the regular LayerService path. Sample only selected actions
  // that actually author a visibility switch, and emit sparse state changes.
  const visibleAt = (row: typeof first, frame: number) =>
    evaluateLayerPreTrackState(row.shot, row.layer, frameTimeMs(frame), project).visible;
  const visibilityA = hasVisibilityA ? Array.from({ length: span + 1 }, (_, i) => visibleAt(first, input.startFrame + i)) : undefined;
  const visibilityB = hasVisibilityB ? Array.from({ length: span + 1 }, (_, i) => visibleAt(second, secondStart + i)) : undefined;
  const visibilityDisagrees = visibilityA && visibilityB && visibilityA.some((value, i) => value !== visibilityB[i]);
  const visibilityKeys: { timeMs: number; visible: boolean }[] = [];
  let visibilitySide: 'first' | 'second' | undefined;
  if (input.mode !== 'off' && (visibilityA || visibilityB)) {
    if (input.mode === 'override') visibilitySide = visibilityB ? 'second' : undefined;
    else {
      if (visibilityDisagrees && !input.visibilityConflict)
        throw Error('两个动作的显隐不一致；请选择动作一或动作二的显隐，不进行数值混合。');
      visibilitySide = visibilityA && visibilityB ? input.visibilityConflict ?? 'first' : visibilityA ? 'first' : 'second';
    }
    const selected = visibilitySide === 'first' ? visibilityA : visibilitySide === 'second' ? visibilityB : undefined;
    if (selected) {
      if (visibilityEvents(target).some(event => event.startMs >= frameTimeMs(input.targetStartFrame)))
        throw Error('目标已有显隐关键帧；请选择空白目标或独立尾段，不覆盖原显隐。');
      const baseline = visibleAt(target, Math.max(0, input.targetStartFrame - 1));
      let previous = baseline;
      for (const [i, visible] of selected.entries()) {
        if (visible !== previous) visibilityKeys.push({ timeMs: frameTimeMs(input.targetStartFrame + i), visible });
        previous = visible;
      }
      if (previous !== baseline) visibilityKeys.push({ timeMs: frameTimeMs(end + 1), visible: baseline });
    }
  }
  const conflictProperties: string[] = active.filter(property =>
    aa.some(track => track.property === property) && bb.some(track => track.property === property));
  if (visibilityA && visibilityB) conflictProperties.push('appearance.visible');
  return { mode: input.mode, conflictProperties,
    keys: input.mode === 'off' || !active.length ? [] : [...(input.targetStartFrame ? [neutral(input.targetStartFrame - 1)] : []),
      ...keys, neutral(end + 1)], ...(visibilityA || visibilityB ? { visibilityKeys, visibilitySide } : {}),
    sampling: !active.length ? 'native-frame-switch-visibility' as const :
      active.some(property => property !== 'transform.offsetX' && property !== 'transform.offsetY')
        ? 'native-frame-baked-transform' as const : 'native-frame-baked-position-only' as const };

}

function plainOrdinaryImage(project: Project, { shot, layer }: ReturnType<typeof ordinaryImage>, scopedTake = false, allowVisibility = false) {
  const ownEvents = shot.timelineEvents.filter(event => event.layerId === layer.id);
  // Only standalone, exact authored frame switches qualify. Legacy timed
  // or generated/owned visibility has another owner and remains protected.
  const eventTimes = new Set<number>();
  const independentVisibility = allowVisibility && ownEvents.every(event => {
    if (event.type !== 'visibility' || event.switchClock !== 'frame' || event.comicCue ||
        event.startMs !== event.endMs || !isValidFrameTime(event.startMs) || eventTimes.has(event.startMs)) return false;
    eventTimes.add(event.startMs);
    return true;
  });
  return !layer.parentLayerId && !layer.parentSpaceOffset && !layer.parentAttachment && !layer.parentKeys?.length &&
    !layer.maskTargets && !shot.layers.some(row => row.parentLayerId === layer.id || row.parentKeys?.some(key => key.parentLayerId === layer.id) ||
      row.maskTargets?.includes(layer.id) || row.particleEmitter?.anchor?.layerId === layer.id || row.animationTimeLink?.sourceLayerId === layer.id ||
      row.contactPasses?.some(pass => pass.handoffLink?.rightPropId === layer.id || pass.handoffSource?.propId === layer.id)) && !layer.effectStack?.length && !layer.visualEffects &&
    !layer.pinWarp && !layer.particleEmitter && !layer.proceduralMotion && !layer.contactMarks &&
    !layer.contactPasses?.length && !layer.doorGrip && !layer.endEffectorLocks && !layer.animationTimeLink &&
    !layer.depthKeys?.length && !layer.controllerTracks?.length && !shot.sharedSceneLink && !shot.recurringRules?.length &&
    (scopedTake || !project.shotTakes?.some(set => set.shotId === shot.id)) && !shot.effectCues?.some(cue => cue.layerIds.includes(layer.id) || cue.sourceLayerId === layer.id || cue.anchorLayerId === layer.id) &&
    !project.shots.some(other => other.id !== shot.id && other.layers.some(row => row.contactPasses?.some(pass =>
      (pass.handoffLink?.rightShotId === shot.id && pass.handoffLink.rightPropId === layer.id) ||
      (pass.handoffSource?.shotId === shot.id && pass.handoffSource.propId === layer.id)))) &&
    (!ownEvents.length || independentVisibility);
}


/** Exact selected native transform keys are a precondition, not an inferred
 * performance. Closed pulses with a neutral following hold can change length
 * without changing the next repetition or authored curve. */
export function applyOrdinaryPositionRangeRetime(project: Project, shotId: string, layerId: string, input: OrdinaryPositionRangeRetime) {
  assertShotEditable(project, shotId);
  if (input.expectedKeys.length < 2 || input.expectedKeys.length > 100 ||
      input.expectedKeys.some(key => !isValidFrameTime(key.timeMs)))
    throw Error('Choose a bounded sequence of native frame keys.');
  const image = ordinaryImage(project, shotId, layerId);
  if (!plainOrdinaryImage(project, image, false, true)) throw Error('Selected image depends on other scene execution.');
  const track = targetTracks(image.layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId })
    .find(row => row.property === input.property);
  const start = input.expectedKeys[0]!.timeMs, end = input.expectedKeys.at(-1)!.timeMs;
  const actual = track?.keys.filter(key => key.timeMs >= start && key.timeMs <= end);
  if (!track || track.localControllerBakeId || stableReceiptJson(actual) !== stableReceiptJson(input.expectedKeys) ||
    input.expectedKeys.some(key => key.dialogueAnchorId)) throw Error('Selected native keys have changed.');
  if (input.mode === 'move') {
    // The recoil may interpolate into both neighbours. Keep their exact keys
    // fixed and let the same curve editor reject crossings and collisions.
    const first = track.keys.findIndex(key => key.timeMs === start);
    const before = track.keys[first - 1], after = track.keys[first + input.expectedKeys.length];
    if (input.property !== 'transform.offsetX' || !before || !after ||
        stableReceiptJson({ before, after }) !== stableReceiptJson(input.fixedEdges))
      throw Error('选段两端的相邻关键帧已变化，请核对击中和收尾。');
    if ((project.editorialSequences ?? []).flatMap(seq => seq.occurrences.filter(row => row.shotId === shotId)).length > 1)
      throw Error('同一镜头有多次出场，请先另存选中的演法。');
  } else if (input.mode !== 'reverse') {
    const last = input.expectedKeys.at(-1)!;
    const effective = shotWithRetainedInterpolation(image.shot).layers.find(layer => layer.id === layerId)
      ?.shotMotion?.tracks.find(row => row.property === input.property && row.target.kind === 'layer' && row.target.layerId === layerId);
    const next = effective?.keys.find(key => key.timeMs > end);
    if (next && (next.value !== last.value || last.curveToNext || last.interpolationToNext !== 'linear'))
      throw Error('The adjacent segment does not provide an independent hold.');
  }
  return retimeAnimationPropertyRange(project, { shotId, target: { kind: 'layer', layerId }, property: input.property },
    { startMs: start, endMs: end, mode: input.mode, frames: input.frames ?? 0 });
}

/** Explicit event mapping, in the same persisted authoring frame clock as
 * the native range scale/move. A selected key is a concrete event, not an
 * inferred waveform peak or arbitrary interpolation position. */
export function ordinarySoundAnchorMapping(entries: OrdinaryPositionGroupRetime['entries'],
  group: NonNullable<OrdinaryPositionGroupRetime['soundGroup']>) {
  const anchor = entries.find(entry => entry.layerId === group.anchor.layerId && entry.property === group.anchor.property);
  const anchorKey = anchor?.expectedKeys.find(key => key.timeMs === group.anchor.timeMs);
  if (!anchor || anchor.mode === 'fixed' || !anchorKey || !isValidFrameTime(anchorKey.timeMs)) throw Error('带声组须指定组选段中的节拍键。');
  const frameRange = (entry: OrdinaryPositionGroupRetime['entries'][number]) => {
    const start = frameIndexForTimeMs(entry.expectedKeys[0]!.timeMs), end = frameIndexForTimeMs(entry.expectedKeys.at(-1)!.timeMs);
    return { start, end, frames: entry.frames ?? end - start, offset: entry.offsetFrames };
  };
  const range = frameRange(anchor);
  if (range.end <= range.start || range.start + range.offset < 0)
    throw Error('带声组节拍键必须在有效选段内映射。');
  if (group.eventMapping) {
    // Two axes of one authored gesture must share the same actual interval
    // and mapping. No inferred correspondence between separately timed axes.
    const perLayer = new Map<string, ReturnType<typeof frameRange>>();
    for (const entry of entries) {
      const next = frameRange(entry);
      const prior = perLayer.get(entry.layerId);
      if (prior && stableReceiptJson(prior) !== stableReceiptJson(next))
        throw Error('同一对象 X/Y 变速时间映射不一致。');
      perLayer.set(entry.layerId, next);
    }
  } else if (range.frames !== range.end - range.start || (!anchor.offsetFrames && anchor.mode === undefined) || entries.some(entry => {
    if (entry !== anchor && (entry.mode === 'fixed' || entry.mode === 'independent')) return false;
    const span = frameRange(entry);
    if (span.offset !== range.offset) return true;
    return span.frames !== span.end - span.start;
  })) throw Error('带声组统一平移；变速需明确节拍键时间映射。');
  const beforeMs = group.anchor.timeMs;
  const afterFrame = range.start + range.offset +
    Math.round((frameIndexForTimeMs(beforeMs) - range.start) * range.frames / (range.end - range.start));
  if (afterFrame < 0) throw Error('节拍起点超出授权范围。');
  const afterMs = frameTimeMs(afterFrame);
  return { beforeMs, afterMs, deltaMs: afterMs - beforeMs, anchorKey };
}

export interface OrdinarySoundGroupLayerOption {
  id: string;
  name: string;
  markerId: string;
  markerName: string;
  cueId: string;
  authorized: boolean;
}

export type OrdinarySoundGroupConflictCode =
  | 'marker-cue-not-unique'
  | 'marker-unsupported-target'
  | 'layer-missing'
  | 'layer-locked'
  | 'layer-in-entries'
  | 'layer-multi-cue'
  | 'layer-constrained'
  | 'audio-locked'
  | 'audio-unbound-cue';

export interface OrdinarySoundGroupConflict {
  code: OrdinarySoundGroupConflictCode;
  subjectId: string;
  message: string;
}

export class OrdinarySoundGroupConflictError extends Error {
  readonly conflict: OrdinarySoundGroupConflict;
  constructor(conflict: OrdinarySoundGroupConflict) {
    super(conflict.message);
    this.name = 'OrdinarySoundGroupConflictError';
    this.conflict = conflict;
  }
}

export interface OrdinarySoundGroupInspection {
  layers: OrdinarySoundGroupLayerOption[];
  conflicts: OrdinarySoundGroupConflict[];
}

function shiftCueTimestamp(value: number, deltaMs: number, deltaFrames: number): number {
  if (frameTimeMs(frameIndexForTimeMs(value)) !== value) return value + deltaMs;
  const targetFrame = frameIndexForTimeMs(value) + deltaFrames;
  // Never clamp negative frame indices to 0; preserve negativity so bounds checks reject them.
  return targetFrame < 0 ? Math.round(targetFrame * 1000 / 24) : frameTimeMs(targetFrame);
}

function cueLayerMovedTimes(layer: Shot['layers'][number]): number[] {
  const times: number[] = [];
  if (layer.startTimeMs !== undefined) times.push(layer.startTimeMs);
  for (const track of layer.shotMotion?.tracks ?? []) {
    for (const key of track.keys) {
      if (key.timeMs !== 0) times.push(key.timeMs);
    }
  }
  return times;
}

type CueAffectedSpan = { startMs: number; endMs: number; reason: 'interpolation' | 'timing' };

const INTERPOLATION_PROBES = [0, 0.1, 0.25, 0.5, 0.75, 0.9] as const;

function mergeCueAffectedSpans(spans: readonly CueAffectedSpan[]): CueAffectedSpan[] {
  const sorted = spans
    .filter(span => span.endMs > span.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: CueAffectedSpan[] = [];
  for (const span of sorted) {
    const prev = merged.at(-1);
    if (prev && span.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, span.endMs);
      if (span.reason === 'interpolation') prev.reason = 'interpolation';
    } else {
      merged.push({ startMs: span.startMs, endMs: span.endMs, reason: span.reason });
    }
  }
  return merged;
}

/** Half-open spans [startMs, endMs) where a cue-driven layer's evaluated pose
 * or playback/visibility timing changes between beforeLayer and afterLayer. */
function cueLayerAffectedSpans(
  beforeLayer: Shot['layers'][number],
  afterLayer: Shot['layers'][number],
  durationMs: number,
): CueAffectedSpan[] {
  const spans: CueAffectedSpan[] = [];
  if (beforeLayer.startTimeMs !== undefined && afterLayer.startTimeMs !== undefined &&
      beforeLayer.startTimeMs !== afterLayer.startTimeMs) {
    const startMs = Math.max(0, Math.min(beforeLayer.startTimeMs, afterLayer.startTimeMs));
    const kind = beforeLayer.source?.kind;
    const endMs = kind === 'animation' || kind === 'video' || kind === 'composition' || kind === 'particle'
      ? durationMs
      : Math.min(durationMs, Math.max(beforeLayer.startTimeMs, afterLayer.startTimeMs));
    if (endMs > startMs) spans.push({ startMs, endMs, reason: 'timing' });
  }
  const beforeTracks = beforeLayer.shotMotion?.tracks ?? [];
  const afterTracks = afterLayer.shotMotion?.tracks ?? [];
  for (let index = 0; index < beforeTracks.length; index++) {
    const beforeTrack = beforeTracks[index]!;
    const afterTrack = afterTracks[index];
    if (!afterTrack || !beforeTrack.keys.length || !afterTrack.keys.length) continue;
    if (afterTrack.keys.some((key, i) => i > 0 && key.timeMs < afterTrack.keys[i - 1]!.timeMs)) continue;
    const points = [...new Set([
      0,
      ...beforeTrack.keys.map(key => key.timeMs),
      ...afterTrack.keys.map(key => key.timeMs),
      durationMs,
    ])]
      .filter(time => time >= 0 && time <= durationMs)
      .sort((a, b) => a - b);
    for (let i = 0; i < points.length - 1; i++) {
      const startMs = points[i]!;
      const endMs = points[i + 1]!;
      if (endMs <= startMs) continue;
      const width = endMs - startMs;
      const changed = INTERPOLATION_PROBES.some(fraction => {
        const sampleTime = startMs + width * fraction;
        return Math.abs(
          evaluateAnimationTrackAtExactTime(beforeTrack, sampleTime) -
          evaluateAnimationTrackAtExactTime(afterTrack, sampleTime),
        ) > 1e-6;
      });
      if (changed) spans.push({ startMs, endMs, reason: 'interpolation' });
    }
  }
  return mergeCueAffectedSpans(spans);
}

/** Half-open [startMs, endMs) envelope covering an authorized cue-driven layer's
 * moved keys and value-changing spans using followEffectCues frame-grid semantics. */
export function cueLayerAffectedTimeRange(
  shot: Shot,
  markers: readonly { id: string; timeMs: number }[],
  layerId: string,
  deltaMs: number,
): { startMs: number; endMs: number } | null {
  const layer = shot.layers.find(row => row.id === layerId);
  if (!layer) return null;
  const marker = markers.find(row => shot.effectCues?.some(cue =>
    cue.driver.kind === 'marker' && cue.driver.id === row.id && cue.layerIds.includes(layerId)));
  const deltaFrames = marker && deltaMs ? frameIndexForTimeMs(marker.timeMs + deltaMs) - frameIndexForTimeMs(marker.timeMs) : 0;
  const movedPairs = cueLayerMovedTimes(layer).map(time => ({
    time,
    nextTime: deltaMs ? shiftCueTimestamp(time, deltaMs, deltaFrames) : time,
  }));
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { time, nextTime } of movedPairs) {
    starts.push(Math.min(time, nextTime));
    ends.push(Math.max(time, nextTime) + 1);
  }
  const allWithinShot = movedPairs.every(({ nextTime }) => nextTime >= 0 && nextTime < shot.durationMs);
  if (deltaMs && allWithinShot) {
    const shifted = shiftCueLayerExpected(layer, deltaMs, deltaFrames);
    for (const span of cueLayerAffectedSpans(layer, shifted, shot.durationMs)) {
      starts.push(span.startMs);
      ends.push(span.endMs);
    }
  }
  if (!starts.length) return null;
  return { startMs: Math.min(...starts), endMs: Math.max(...ends) };
}

function analyzeOrdinarySoundGroup(
  shot: Shot,
  markers: readonly { id: string; name: string; timeMs: number }[],
  clips: readonly { id: string; mode: 'follow' | 'fixed' | 'independent' }[],
  authorizedLayerIds: readonly string[] = [],
  entryLayerIds: readonly string[] = [],
  nativeMembers: readonly NativeGroupMember[] = [],
  camera?: NativeCameraGroup,
) {
  const clipById = new Map(shot.audioClips.map(clip => [clip.id, clip]));
  const layerById = new Map(shot.layers.map(layer => [layer.id, layer]));
  const explicit = new Map(clips.map(row => [row.id, row.mode]));
  const authorized = new Set(authorizedLayerIds);
  const entries = new Set(entryLayerIds);
  const following = new Set<string>();
  const fixed = new Set<string>();
  const layers: OrdinarySoundGroupLayerOption[] = [];
  const conflicts: OrdinarySoundGroupConflict[] = [];
  const seenConflicts = new Set<string>();
  const pushConflict = (conflict: OrdinarySoundGroupConflict) => {
    const key = `${conflict.code}:${conflict.subjectId}`;
    if (seenConflicts.has(key)) return;
    seenConflicts.add(key);
    conflicts.push(conflict);
  };
  const markerCues: { marker: NonNullable<Shot['timelineMarkers']>[number]; cue: NonNullable<Shot['effectCues']>[number] }[] = [];
  const drivenLayers = new Map<string, { marker: NonNullable<Shot['timelineMarkers']>[number]; cue: NonNullable<Shot['effectCues']>[number]; layer: Shot['layers'][number] }>();
  const unauthorizedByMarker = new Map<string, { markerName: string; names: string[] }>();
  const seenLayerIds = new Set<string>();

  for (const row of clips) {
    if (row.mode === 'fixed') fixed.add(row.id);
    else following.add(row.id);
  }
  for (const inputMarker of markers) {
    const marker = shot.timelineMarkers?.find(row => row.id === inputMarker.id) ?? inputMarker;
    const cues = shot.effectCues?.filter(row => row.driver.kind === 'marker' && row.driver.id === marker.id) ?? [];
    if (cues.length !== 1) {
      pushConflict({
        code: 'marker-cue-not-unique',
        subjectId: marker.id,
        message: `标记“${marker.name}”关联了 ${cues.length} 条响点关联（不唯一）；请先在原接点整理为唯一关联后再共同改时。`,
      });
      continue;
    }
    const cue = cues[0]!;
    markerCues.push({ marker, cue });
    const unsupported: string[] = [];
    if (cue.eventIds.length) unsupported.push('动作事件');
    if (cue.parentKeys?.length) unsupported.push('交接键');
    if (cue.cameraKeyTimes?.length && !cue.cameraKeyTimes.every(time => camera?.expectedKeys.some(key => key.timeMs === time))) unsupported.push('运镜');
    if (cue.dialogueIds?.length) unsupported.push('对白');
    if (unsupported.length) {
      pushConflict({
        code: 'marker-unsupported-target',
        subjectId: marker.id,
        message: `标记“${marker.name}”还驱动${unsupported.join('、')}；请用原接点编辑入口。`,
      });
    }
    for (const id of cue.layerIds) {
      const layer = layerById.get(id);
      if (!layer) {
        pushConflict({
          code: 'layer-missing',
          subjectId: id,
          message: `标记“${marker.name}”关联的图层已不存在；请先在原接点核对关联。`,
        });
        continue;
      }
      if (layer.locked) {
        pushConflict({
          code: 'layer-locked',
          subjectId: layer.id,
          message: `标记“${marker.name}”驱动的图层“${layer.name}”已锁定；请先解锁或改用原接点编辑入口。`,
        });
        continue;
      }
      if (entries.has(id)) {
        pushConflict({
          code: 'layer-in-entries',
          subjectId: layer.id,
          message: `图层“${layer.name}”同时在选段和标记“${marker.name}”关联中，为避免重复移动请勿重复选中。`,
        });
        continue;
      }
      if (seenLayerIds.has(id) || shot.effectCues?.some(other => other.id !== cue.id && other.layerIds.includes(id))) {
        pushConflict({
          code: 'layer-multi-cue',
          subjectId: layer.id,
          message: `图层“${layer.name}”存在多条响点关联（不唯一）；请先在原接点整理后再共同改时。`,
        });
        continue;
      }
      const verifiedNativeCatch = layer.contactPasses?.length && isNativeBoundCatch(shot, marker, cue,
        nativeMembers.find(row => row.kind === 'generated-catch' && row.layerId === id));
      if ((layer.contactPasses?.length && !verifiedNativeCatch) || shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'motion' && anchor.target.layerId === id)) {
        pushConflict({
          code: 'layer-constrained',
          subjectId: layer.id,
          message: `图层“${layer.name}”含接触过程或对白锚点；请使用原接点编辑入口。`,
        });
        continue;
      }
      seenLayerIds.add(id);
      const isAuthorized = authorized.has(id);
      layers.push({ id, name: layer.name, markerId: marker.id, markerName: marker.name, cueId: cue.id, authorized: isAuthorized });
      if (isAuthorized) {
        drivenLayers.set(id, { marker, cue, layer });
      } else {
        const entry = unauthorizedByMarker.get(marker.id) ?? { markerName: marker.name, names: [] };
        entry.names.push(layer.name);
        unauthorizedByMarker.set(marker.id, entry);
      }
    }
    for (const id of cue.audioClipIds) {
      const locked = !!cue.lockedAudioClipIds?.includes(id);
      const mode = explicit.get(id);
      if (locked && (mode === 'follow' || mode === 'independent')) {
        pushConflict({
          code: 'audio-locked',
          subjectId: id,
          message: `声音“${clipById.get(id)?.name ?? id}”关联已锁定；请改为固定或先通过原关联编辑授权解锁。`,
        });
      }
      if (locked || mode === 'fixed') { fixed.add(id); following.delete(id); }
      else following.add(id);
    }
  }
  const selectedCueIds = new Set(markerCues.map(row => row.cue.id));
  for (const id of following) {
    const clip = clipById.get(id);
    if (!clip) continue;
    const bindings = shot.effectCues?.filter(row => row.audioClipIds.includes(id)) ?? [];
    const unboundCue = bindings.find(row => !selectedCueIds.has(row.id));
    if (bindings.length > 1 || unboundCue || (explicit.get(id) === 'independent' && bindings.length > 0) || shot.effectCues?.some(row => row.driver.kind === 'audio' && row.driver.id === id)) {
      const markerName = unboundCue?.driver.kind === 'marker'
        ? shot.timelineMarkers?.find(row => row.id === unboundCue.driver.id)?.name : undefined;
      const drivenNames = unboundCue?.layerIds.map(layerId => layerById.get(layerId)?.name ?? layerId) ?? [];
      const reason = explicit.get(id) === 'independent' && bindings.length > 0
        ? '仍有正式响点关联，独立调整须先在原接点明确解除关联'
        : markerName
        ? `已绑定到标记“${markerName}”${drivenNames.length ? `（同时驱动图层“${drivenNames.join('、')}”）` : ''}`
        : '含锁定、其他接点或共享关联';
      pushConflict({
        code: 'audio-unbound-cue',
        subjectId: clip.id,
        message: `指定拟音“${clip.name}”${reason}，不能推断归属；请同时选入对应标记并明确授权关联对象，或先在原接点解除关联。`,
      });
    }
  }
  return { layers, conflicts, markerCues, drivenLayers, unauthorizedByMarker, following, fixed };
}

/** Single read-only dependency classification shared by UI controls and domain validation. */
export function inspectOrdinarySoundGroup(
  shot: Shot,
  markers: readonly { id: string; name: string; timeMs: number }[],
  clips: readonly { id: string; mode: 'follow' | 'fixed' | 'independent' }[],
  authorizedLayerIds: readonly string[] = [],
  entryLayerIds: readonly string[] = [],
  nativeMembers: readonly NativeGroupMember[] = [],
  camera?: NativeCameraGroup,
): OrdinarySoundGroupInspection {
  const { layers, conflicts } = analyzeOrdinarySoundGroup(shot, markers, clips, authorizedLayerIds, entryLayerIds, nativeMembers, camera);
  return { layers, conflicts };
}

function shiftCueLayerExpected(layer: Shot['layers'][number], deltaMs: number, deltaFrames: number): Shot['layers'][number] {
  return {
    ...layer,
    ...(layer.startTimeMs === undefined ? {} : { startTimeMs: shiftCueTimestamp(layer.startTimeMs, deltaMs, deltaFrames) }),
    ...(layer.shotMotion ? {
      shotMotion: {
        ...layer.shotMotion,
        tracks: layer.shotMotion.tracks.map(track => ({
          ...track,
          keys: track.keys.map(key => ({ ...key, timeMs: key.timeMs === 0 ? 0 : shiftCueTimestamp(key.timeMs, deltaMs, deltaFrames) })),
        })),
      },
    } : {}),
  };
}

/** The native position group owns geometry; the existing cue and clip
 * planners own audio. Work in the materialized shot (one explicit occurrence
 * when shared), settle each marker first, then move only explicit sounds that
 * did not already follow. Marker-driven layers move only when explicitly
 * authorized and are settled once by the cue planner. */
function retimeOrdinaryGroupSound(base: Project, edited: Project, shotId: string, input: OrdinaryPositionGroupRetime, source: Shot, pinnedTake: boolean) {
  const group = input.soundGroup;
  if (!group) return { project: edited, nativeMembers: [] as NativeReceipt[], verifyBoundVisibility: false };
  const shot = base.shots.find(row => row.id === shotId)!;
  const { beforeMs, afterMs, deltaMs, anchorKey } = ordinarySoundAnchorMapping(input.entries, group);
  const actualAnchor = edited.shots.find(row => row.id === shotId)?.layers.find(row => row.id === group.anchor.layerId)
    ?.shotMotion?.tracks.find(row => row.target.kind === 'layer' && row.target.layerId === group.anchor.layerId &&
      row.property === group.anchor.property)?.keys.find(key => key.timeMs === afterMs);
  if (stableReceiptJson(actualAnchor) !== stableReceiptJson({ ...anchorKey, timeMs: afterMs }))
    throw Error('原生选段没有准确产生节拍键映射；拟音不猜测时位。');
  const clips = new Map(shot.audioClips.map(clip => [clip.id, clip]));
  const layersById = new Map(shot.layers.map(layer => [layer.id, layer]));
  const explicit = new Map(group.clips.map(row => [row.expected.id, row]));
  const authorizedLayerIds = new Set(group.authorizedLayerIds ?? []);
  const protectedRanges = input.protectedRanges ?? [];
  const checkBounds = (first: number, last: number, point: boolean, subject: string) => {
    if (first < input.startMs || last > input.endMs || point && last === input.endMs ||
        first < 0 || last > shot.durationMs) throw Error(`${subject}移出授权区间。`);
    if (protectedRanges.some(range => range.endMs > first && (point ? range.startMs <= last : range.startMs < last)))
      throw Error(`${subject}将侵犯保护区间。`);
  };
  const allowed = (start: number, end: number, point = false, subject = '声音或标记', delta = deltaMs) => {
    checkBounds(Math.min(start, start + delta), Math.max(end, end + delta), point, subject);
  };
  for (const row of group.clips) {
    const actual = clips.get(row.expected.id);
    if (stableReceiptJson(actual) !== stableReceiptJson(row.expected))
      throw Error(`指定声音“${row.expected.name}”（${row.expected.startMs}ms）已变化，请重新核对。`);
  }
  const markerMode = new Map(group.markerPolicies?.map(row => [row.id, row]));
  const markerDelta = (id: string) => {
    const policy = markerMode.get(id);
    return policy?.mode === 'fixed' ? 0 : policy?.mode === 'independent' ? policy.deltaMs! : deltaMs;
  };
  const verifiedMarkers = group.markers.map(expected => {
    const marker = shot.timelineMarkers?.find(row => row.id === expected.id);
    if (!marker || stableReceiptJson(marker) !== stableReceiptJson(expected))
      throw Error(`指定标记“${expected.name}”（${expected.timeMs}ms）已变化，请重新核对。`);
    if (markerDelta(marker.id)) allowed(marker.timeMs, marker.timeMs, true, `标记“${marker.name}”`, markerDelta(marker.id));
    return marker;
  });
  const analysis = analyzeOrdinarySoundGroup(
    shot,
    verifiedMarkers.filter(marker => markerMode.get(marker.id)?.mode !== 'fixed'),
    group.clips.map(row => ({ id: row.expected.id, mode: row.mode })),
    group.authorizedLayerIds ?? [],
    input.entries.map(entry => entry.layerId),
    input.nativeGroup?.members,
    input.nativeGroup?.camera,
  );
  if (analysis.conflicts.length) throw new OrdinarySoundGroupConflictError(analysis.conflicts[0]!);
  if (analysis.unauthorizedByMarker.size) {
    const first = [...analysis.unauthorizedByMarker.values()][0]!;
    throw Error(`标记“${first.markerName}”还驱动图层“${first.names.join('、')}”（需额外授权，未选中不得静默跟移）；请明确将其纳入本次授权同移，或改用原接点编辑入口。`);
  }
  const { markerCues, following, fixed } = analysis;
  for (const marker of verifiedMarkers.filter(row => markerMode.get(row.id)?.mode === 'fixed')) {
    for (const cue of shot.effectCues?.filter(row => row.driver.kind === 'marker' && row.driver.id === marker.id) ?? []) {
      for (const id of cue.audioClipIds) {
        if (clips.get(id)?.role === 'sfx' && !shot.dialogues.some(line => line.audioClipId === id)) fixed.add(id);
      }
    }
  }
  const clipDeltas = new Map<string, number>();
  for (const id of following) {
    const policy = explicit.get(id);
    const driver = markerCues.find(row => row.cue.audioClipIds.includes(id));
    clipDeltas.set(id, policy?.mode === 'independent' ? policy.deltaMs! : driver ? markerDelta(driver.marker.id) : deltaMs);
  }
  const nativeBound = new Map([...analysis.drivenLayers].flatMap(([id, entry]) => {
    const row = input.nativeGroup?.members.find(row => row.kind === 'generated-catch' && row.layerId === id);
    return row && isNativeBoundCatch(shot, entry.marker, entry.cue, row) ? [[id, row] as const] : [];
  }));
  // Never let a later cue/native gaze change geometry used by a bound native
  // contact. Validate the entire selected set before any cue settlement, so
  // rearranging marker order cannot turn an invalid catch into a valid one.
  for (const [id] of nativeBound) {
    const dependencies = boundCatchDependencyIds(shot, id);
    const conflicts = [...analysis.drivenLayers].some(([otherId, entry]) =>
      otherId !== id && dependencies.has(otherId) && markerDelta(entry.marker.id) !== 0) ||
      input.nativeGroup?.members.some(row => {
        const otherId = row.kind === 'new-gaze' ? row.gaze.layerId : row.layerId;
        return otherId !== id && row.mode !== 'fixed' && dependencies.has(otherId);
      });
    if (conflicts) throw Error('生成接住的接手者、脱手者、手骨所属图层、同素材副本或其父级依赖也将改变；请分开预演，不采纳整组。');
  }
  const nativeMembers: NativeReceipt[] = [];
  const nativeExpectedLayers = new Map<string, Shot['layers'][number]>();
  const chosenNativeAnchor = input.nativeGroup?.anchor;
  const nativeMapping = chosenNativeAnchor ? ordinarySoundAnchorMapping(input.entries, {
    anchor: chosenNativeAnchor, eventMapping: chosenNativeAnchor.eventMapping, clips: [], markers: [],
  }) : { beforeMs, afterMs };
  const nativeFollowFrames = frameIndexForTimeMs(nativeMapping.afterMs) - frameIndexForTimeMs(nativeMapping.beforeMs);
  const cueDrivenLayerIds = new Map<string, { marker: NonNullable<Shot['timelineMarkers']>[number]; cue: NonNullable<Shot['effectCues']>[number]; layer: Shot['layers'][number]; deltaFrames: number; deltaMs: number }>();
  for (const [id, entry] of analysis.drivenLayers) {
    const deltaMs = markerDelta(entry.marker.id);
    const deltaFrames = deltaMs ? frameIndexForTimeMs(entry.marker.timeMs + deltaMs) - frameIndexForTimeMs(entry.marker.timeMs) : 0;
    if (deltaMs && !nativeBound.has(id)) {
      const movedPairs = cueLayerMovedTimes(entry.layer).map(time => ({
        time,
        nextTime: shiftCueTimestamp(time, deltaMs, deltaFrames),
      }));
      for (const { nextTime } of movedPairs) {
        if (nextTime < 0 || nextTime >= shot.durationMs) {
          throw Error(`已授权图层“${entry.layer.name}”移出镜头范围（0–${shot.durationMs}ms）；请减小改时幅度或取消授权该图层后改用原接点编辑。`);
        }
      }
      const shifted = shiftCueLayerExpected(entry.layer, deltaMs, deltaFrames);
      for (const affectedSpan of cueLayerAffectedSpans(entry.layer, shifted, shot.durationMs)) {
        const changeDesc = affectedSpan.reason === 'interpolation' ? '相邻插值会改变画面' : '出场或播放时段会改变画面';
        const guidance = affectedSpan.reason === 'interpolation'
          ? '先在该图层前段补静态保持键，或取消授权该图层后改用原接点编辑'
          : '或取消授权该图层后改用原接点编辑';
        const conflict = protectedRanges.find(range => range.endMs > affectedSpan.startMs && range.startMs < affectedSpan.endMs);
        if (conflict) {
          throw Error(`已授权图层“${entry.layer.name}”在 ${affectedSpan.startMs}–${affectedSpan.endMs}ms 的${changeDesc}，与保护区间 ${conflict.startMs}–${conflict.endMs}ms 重叠；请调整保护区间、${guidance}。`);
        }
        if (affectedSpan.startMs < input.startMs || affectedSpan.endMs > input.endMs) {
          throw Error(`已授权图层“${entry.layer.name}”在 ${affectedSpan.startMs}–${affectedSpan.endMs}ms 的${changeDesc}，超出授权区间 ${input.startMs}–${input.endMs}ms；请扩大授权区间、${guidance}。`);
        }
      }
      for (const { time, nextTime } of movedPairs) {
        // The spans above protect changes between keys. A static hold may
        // cross a protected range, but neither key endpoint may be edited in it.
        const subject = `已授权图层“${entry.layer.name}”`;
        checkBounds(time, time, true, subject);
        checkBounds(nextTime, nextTime, true, subject);
      }
    }
    cueDrivenLayerIds.set(id, { ...entry, deltaFrames, deltaMs });
  }
  for (const id of authorizedLayerIds) {
    if (!cueDrivenLayerIds.has(id)) {
      const name = layersById.get(id)?.name ?? id;
      throw Error(`授权跟随图层“${name}”不在所选标记的关联内；请重新核对标记与授权对象。`);
    }
  }
  for (const id of new Set([...following, ...fixed])) {
    const clip = clips.get(id);
    if (!clip || clip.role !== 'sfx' || clip.endMs <= clip.startMs ||
        shot.dialogues.some(line => line.audioClipId === id))
      throw Error(`声音“${clip?.name ?? id}”不是明确的独立拟音，不移动对白或其他音轨。`);
    if (following.has(id)) {
      if (fixed.has(id)) throw Error(`指定拟音“${clip.name}”含锁定或冲突策略，不能推断归属。`);
      if (resolveClipSyncPoint(clip)?.outOfTrimRange) throw Error(`拟音“${clip.name}”的原响点已裁出声音素材范围。`);
      const shift = clipDeltas.get(id)!;
      if (shift) allowed(clip.startMs, clip.endMs, false, `拟音“${clip.name}”`, shift);
    }
  }
  // Reuse the clip group bounds for the entire requested translation;
  // the group must not clamp differently from the chosen native motion.
  const movements = new Map<number, { kind: 'sfx'; clipId: string }[]>();
  for (const [clipId, shift] of clipDeltas) {
    movements.set(shift, [...(movements.get(shift) ?? []), { kind: 'sfx', clipId }]);
  }
  for (const [shift, refs] of movements) {
    if (planClipGroupMove(base, { shotId, clips: refs, requestedDeltaMs: shift }).effectiveDeltaMs !== shift)
      throw Error(`拟音“${refs.map(ref => clips.get(ref.clipId)?.name ?? ref.clipId).join('、')}”无法精确平移。`);
  }
  const consumed = new Set<string>();
  let candidate = edited;
  for (const { marker, cue } of markerCues) {
    const deltaMs = markerDelta(marker.id);
    if (!deltaMs) {
      if (cue.layerIds.some(id => nativeBound.has(id))) throw Error('生成接住与其绑定标记须在同一准确帧移动。');
      cue.audioClipIds.forEach(id => consumed.add(id)); continue;
    }
    const policy = cue.audioClipIds.filter(id => explicit.get(id)?.mode === 'fixed' && !cue.lockedAudioClipIds?.includes(id))
      .map(clipId => ({ clipId, mode: 'lock' as const }));
    // Materialized occurrence playback may already pin an independently
    // revised audio placement. Preserve its actual current sync relationship
    // instead of restoring any older source cue offset.
    const syncOffsets = cue.audioSyncOffsets?.map(row => {
      const clip = clips.get(row.clipId);
      const originalClip = source.audioClips.find(item => item.id === row.clipId);
      return !pinnedTake || !originalClip || clip?.startMs === originalClip.startMs ||
        clip?.syncPointSourceMs === undefined || fixed.has(row.clipId) ? row :
        { ...row, offsetMs: clip.startMs + clip.syncPointSourceMs - clip.offsetMs - marker.timeMs };
    });
    if (stableReceiptJson(syncOffsets) !== stableReceiptJson(cue.audioSyncOffsets)) {
      candidate = { ...candidate, shots: candidate.shots.map(row => row.id !== shotId ? row : {
        ...row, effectCues: row.effectCues?.map(item => item.id === cue.id ? { ...item, audioSyncOffsets: syncOffsets } : item),
      }) };
    }
    const settle = () => {
      const result = planEffectCueRetime(candidate, shotId, cue.id, marker.timeMs + deltaMs, policy, !!cue.cameraKeyTimes?.length && !!input.nativeGroup?.camera);
      if (result.receipt.conflicts.length || !result.receipt.changed)
        throw Error(result.receipt.conflicts[0] ?? '指定响点无法平移。');
      return result;
    };
    const native = nativeBound.get(cue.layerIds[0]!);
    if (native) {
      const result = planNativeGroupRetime(base, candidate, shotId, {
        ...input, nativeGroup: { members: [native] },
      }, nativeFollowFrames, { cueId: cue.id, fromMs: marker.timeMs, toMs: marker.timeMs + deltaMs,
        settle: () => {
          const result = settle();
          if (!result.nativeCatchEvidence) throw Error('原接点未产生原生生成接住证据。');
          return { project: result.project, ...result.nativeCatchEvidence };
        } });
      candidate = result.project;
      nativeMembers.push(...result.members);
      nativeExpectedLayers.set(cue.layerIds[0]!, candidate.shots.find(row => row.id === shotId)!
        .layers.find(row => row.id === cue.layerIds[0])!);
    } else candidate = settle().project;
    cue.audioClipIds.forEach(id => consumed.add(id));
  }
  for (const [shift, refs] of movements) {
    const remaining = refs.filter(row => !consumed.has(row.clipId));
    if (!remaining.length || !shift) continue;
    const plan = planClipGroupMove(candidate, { shotId, clips: remaining, requestedDeltaMs: shift });
    if (plan.effectiveDeltaMs !== shift) throw Error('指定拟音无法精确平移。');
    candidate = applyClipGroupMove(candidate, plan);
  }
  const after = candidate.shots.find(row => row.id === shotId)!;
  const editedShot = edited.shots.find(row => row.id === shotId)!;
  const expectedLayers = editedShot.layers.map(layer => {
    const native = nativeExpectedLayers.get(layer.id);
    if (native) return native;
    const driven = cueDrivenLayerIds.get(layer.id);
    return driven && driven.deltaMs ? shiftCueLayerExpected(layer, driven.deltaMs, driven.deltaFrames) : layer;
  });
  const geometry = (row: Shot) => ({ ...row, layers: [], audioClips: [], effectCues: undefined, timelineMarkers: undefined });
  if (stableReceiptJson(geometry(after)) !== stableReceiptJson(geometry(editedShot)) ||
      stableReceiptJson(after.layers) !== stableReceiptJson(expectedLayers) ||
      stableReceiptJson(after.effectCues?.filter(row => !markerCues.some(({ cue }) => cue.id === row.id))) !==
        stableReceiptJson(shot.effectCues?.filter(row => !markerCues.some(({ cue }) => cue.id === row.id))))
    throw Error('指定声音或标记的依赖会影响未选表演或其他关联；整组不采纳。');
  const expectedMarkers = shot.timelineMarkers?.map(marker => markerCues.some(row => row.marker.id === marker.id)
    ? { ...marker, timeMs: marker.timeMs + markerDelta(marker.id) } : marker);
  if (stableReceiptJson(expectedMarkers?.slice().sort((a, b) => a.id.localeCompare(b.id))) !==
      stableReceiptJson(after.timelineMarkers?.slice().sort((a, b) => a.id.localeCompare(b.id))))
    throw Error('指定标记或未选标记未保持准确范围。');
  // Exact final once-only assertion, including duration/trim, unselected
  // same-name clips and all fixed or muted tracks. No extra write is permitted.
  for (const clip of shot.audioClips) {
    const delta = clipDeltas.get(clip.id) ?? 0;
    if (stableReceiptJson(after.audioClips.find(row => row.id === clip.id)) !==
        stableReceiptJson({ ...clip, startMs: clip.startMs + delta, endMs: clip.endMs + delta }))
      throw Error('拟音未保留准确相对时差或误动未选内容；整组不采纳。');
  }
  if (expectedMarkers && markerCues.some(({ marker }) => markerDelta(marker.id))) candidate = { ...candidate, shots: candidate.shots.map(row => row.id === shotId ?
    { ...row, timelineMarkers: expectedMarkers } : row) };
  const authorizedLayerReceipts = [...cueDrivenLayerIds.values()].filter(row => !nativeExpectedLayers.has(row.layer.id)).map(({ marker, cue, layer }) => {
    const updated = after.layers.find(row => row.id === layer.id)!;
    const beforeTimes = cueLayerMovedTimes(layer);
    const afterTimes = cueLayerMovedTimes(updated);
    const layerBeforeMs = layer.startTimeMs ?? (beforeTimes.length ? Math.min(...beforeTimes) : 0);
    const layerAfterMs = updated.startTimeMs ?? (afterTimes.length ? Math.min(...afterTimes) : 0);
    return { id: layer.id, name: layer.name, markerId: marker.id, cueId: cue.id,
      mode: 'follow' as const, authorized: true as const, beforeMs: layerBeforeMs, afterMs: layerAfterMs };
  });
  const verifyBoundVisibility = nativeMembers.length > 0 && ([...analysis.drivenLayers].filter(([, entry]) =>
    markerDelta(entry.marker.id) !== 0).length > 1 ||
    input.nativeGroup?.members.some(row => row.mode !== 'fixed' && !nativeMembers.some(done =>
      row.kind === 'generated-catch' && done.id === row.layerId)));
  return { project: candidate, nativeMembers, verifyBoundVisibility, soundGroup: { deltaMs,
    anchor: group.anchor, ...(group.eventMapping && { eventMapping: { beforeMs, afterMs } }), markers: verifiedMarkers.map(marker => ({ id: marker.id, beforeMs: marker.timeMs, afterMs: marker.timeMs + markerDelta(marker.id) })),
    clips: [...new Set([...following, ...fixed])].map(id => ({ id, name: clips.get(id)!.name,
      explicit: explicit.has(id), markerFollow: consumed.has(id), mode: (following.has(id) ? explicit.get(id)?.mode ?? 'follow' : 'fixed') as 'follow' | 'fixed' | 'independent',
      beforeMs: clips.get(id)!.startMs, afterMs: after.audioClips.find(row => row.id === id)!.startMs })),
    ...(authorizedLayerReceipts.length && { layers: authorizedLayerReceipts }) } };
}

/** A bounded ordinary transform range, including an explicitly chosen private occurrence. */
export function planOrdinaryTransformAmplitude(project: Project, shotId: string, layerId: string, raw: OrdinaryTransformAmplitude,
  createId = () => crypto.randomUUID()) {
  const input = OrdinaryTransformAmplitudeSchema.parse(raw);
  assertShotEditable(project, shotId);
  const source = project.shots.find(row => row.id === shotId);
  if (!source) throw Error('镜头已不存在。');
  const bounds = input.sequenceId && input.occurrenceId
    ? resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId) : undefined;
  const sequence = bounds?.sequence, span = bounds?.span, occurrence = bounds?.picked;
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  const startMs = input.expectedKeys[0]!.timeMs, endMs = input.expectedKeys.at(-1)!.timeMs;
  if (bounds && (bounds.span.shot.id !== shotId || bounds.span.rate !== 1 ||
      bounds.picked.cueRetimeSelection || bounds.picked.intentionalAirborne?.length || bounds.picked.intentionalMisses?.length ||
      startMs < bounds.sourceMin || endMs >= bounds.sourceMax)) throw Error('所选出场或保护范围不适用。');
  if (!span && (set || project.editorialSequences?.some(row => row.occurrences.some(item => item.shotId === shotId))))
    throw Error('共享镜头必须明确指定独立出场。');
  const shot = span?.shot ?? source;
  const base: Project = span ? { ...project, shots: project.shots.map(row => row.id === shotId ? shot : row) } : project;
  const image = ordinaryImage(base, shotId, layerId);
  if (!plainOrdinaryImage(base, image, !!span)) throw Error('选择的图片具有接触、效果或共享依赖，请保留原演法。');
  const track = targetTracks(image.layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId }).find(row => row.property === input.property);
  if (!track || stableReceiptJson(track.keys.filter(key => key.timeMs >= startMs && key.timeMs <= endMs)) !== stableReceiptJson(input.expectedKeys))
    throw Error('选段已变化，请重新选择。');
  const edited = refineAnimationPropertyAmplitude(base, { shotId, target: { kind: 'layer', layerId }, property: input.property }, startMs, endMs, input.factor);
  const keys = edited.shots.find(row => row.id === shotId)!.layers.find(row => row.id === layerId)!
    .shotMotion!.tracks.find(row => row.target.kind === 'layer' && row.property === input.property)!.keys;
  if (edited === base) return { project, previewProject: base, keys };
  if (!span || !occurrence || !sequence) return { project: edited, previewProject: edited, keys };
  const alternate = edited.shots.find(row => row.id === shotId)!;
  const existing = set ?? { shotId, activeId: createId(), takes: [] };
  const prior = existing.takes.length ? existing.takes : [{ id: existing.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  return { project: ProjectSchema.parse({ ...project,
    shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== shotId),
      { ...existing, takes: [...prior, { id: takeId, name: '幅度精修 ' + takeId, overrides: shotTakeOverrides(source, alternate) }] }],
    editorialSequences: project.editorialSequences!.map(row => row.id !== sequence.id ? row : {
      ...row, occurrences: row.occurrences.map(item => item.id !== occurrence.id ? item : { ...item, takeId }),
    }),
  }), previewProject: edited, keys, takeId };
}

/** Both boundaries must hold independently. An open flight holds its last value after the final key. */
export function planOrdinaryPositionGroupRetime(project: Project, shotId: string, raw: OrdinaryPositionGroupRetime,
  createId = () => crypto.randomUUID()) {
  const input = OrdinaryPositionGroupRetimeSchema.parse(raw);
  assertShotEditable(project, shotId);
  const source = project.shots.find(row => row.id === shotId);
  if (!source) throw Error('镜头已不存在。');
  const bounds = input.sequenceId && input.occurrenceId
    ? resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId) : undefined;
  const sequence = bounds?.sequence, span = bounds?.span, occurrence = bounds?.picked;
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  if (bounds && (bounds.span.shot.id !== shotId || bounds.span.rate !== 1 ||
      bounds.picked.cueRetimeSelection || bounds.picked.intentionalAirborne?.length || bounds.picked.intentionalMisses?.length ||
      input.startMs < bounds.sourceMin || input.endMs > bounds.sourceMax))
    throw Error('出场、演法、保护收据或共享转场区间不适用。');
  if (!span && (set || project.editorialSequences?.some(row => row.occurrences.some(item => item.shotId === shotId))))
    throw Error('共享镜头必须明确指定独立出场。');
  const shot = span?.shot ?? source;
  if (input.endMs > shot.durationMs || input.protectedRanges?.some(range => range.endMs > shot.durationMs))
    throw Error('授权或保护区间超出镜头。');

  // Temporary materialization only. The native retime service never writes
  // the source of an occurrence; its final alternate is saved as a Take.
  const base: Project = span ? { ...project, shots: project.shots.map(row => row.id === shotId ? shot : row) } : project;
  let edited = base;
  const schedules = new Map<string, { start: number; end: number; offset: number; frames: number }>();
  const results = [];
  const members: { kind: 'position' | 'audio' | 'marker' | 'layer' | 'generated-catch' | 'new-gaze' | 'listener-expression' | 'manual-camera'; evidence?: Record<string, unknown>; id: string;
    property?: string; mode: 'follow' | 'fixed' | 'independent'; timeDomain: 'shot-source-ms';
    beforeMs: number; afterMs: number; beforeEndMs?: number; afterEndMs?: number }[] = [];
  const member = (row: Omit<typeof members[number], 'timeDomain'>) => members.push({ ...row, timeDomain: 'shot-source-ms' });
  const roleByLayer = new Map<string, NonNullable<OrdinaryPositionGroupRetime['entries'][number]['mode']>>();
  const follow = input.entries.find(entry => entry.mode === 'follow');
  for (const entry of input.entries) {
    const layer = shot.layers.find(row => row.id === entry.layerId);
    const label = `${layer?.name ?? '图层'}（${entry.layerId.slice(0, 8)}）${entry.property.endsWith('X') ? 'X' : 'Y'} 轴`;
    if (!layer) throw Error(label + '：对象不存在或已锁定。');
    const mode = entry.mode ?? (input.soundGroup && !input.soundGroup.eventMapping ? 'follow' : 'independent');
    const priorMode = roleByLayer.get(entry.layerId);
    if (priorMode && priorMode !== mode) throw Error(label + '：同一对象 X/Y 轴策略必须一致。');
    roleByLayer.set(entry.layerId, mode);
    if (entry.mode === 'follow' && follow &&
        (entry.offsetFrames !== follow.offsetFrames || entry.frames !== follow.frames))
      throw Error(label + '：跟随成员须遵循同一组选段调整；不同节奏请明确选择独立调整。');
    if (mode === 'fixed') {
      const keys = targetTracks(layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId: layer.id })
        .find(track => track.property === entry.property)?.keys.filter(key =>
          key.timeMs >= entry.expectedKeys[0]!.timeMs && key.timeMs <= entry.expectedKeys.at(-1)!.timeMs);
      if (stableReceiptJson(keys) !== stableReceiptJson(entry.expectedKeys)) throw Error(label + '：固定选段已变化。');
      if (entry.expectedKeys.some(key => !isValidFrameTime(key.timeMs) ||
        key.timeMs < (bounds?.sourceMin ?? 0) || key.timeMs >= (bounds?.sourceMax ?? shot.durationMs)))
        throw Error(label + '：固定选段不在当前出场时间范围内。');
      const beforeMs = keys![0]!.timeMs, beforeEndMs = keys!.at(-1)!.timeMs;
      results.push({ layerId: entry.layerId, property: entry.property, keys: entry.expectedKeys });
      member({ kind: 'position', id: entry.layerId, property: entry.property, mode, beforeMs, afterMs: beforeMs,
        beforeEndMs, afterEndMs: beforeEndMs });
      continue;
    }
    if (layer.locked) throw Error(label + '：对象不存在或已锁定。');
    const image = ordinaryImage(base, shotId, entry.layerId);
    if (!plainOrdinaryImage(base, image, !!span)) throw Error(label + '：存在接触、锁定或共享执行依赖。');
    const track = targetTracks(image.layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId: entry.layerId })
      .find(row => row.property === entry.property);
    const selected = entry.expectedKeys;
    const first = selected[0]!, last = selected.at(-1)!;
    const startFrame = frameIndexForTimeMs(first.timeMs), endFrame = frameIndexForTimeMs(last.timeMs);
    const frames = entry.frames ?? endFrame - startFrame;
    const newStartFrame = startFrame + entry.offsetFrames, newEndFrame = newStartFrame + frames;
    const startIndex = track?.keys.findIndex(key => key.timeMs === first.timeMs) ?? -1;
    const endIndex = track?.keys.findIndex(key => key.timeMs === last.timeMs) ?? -1;
    const before = track?.keys[startIndex - 1], after = track?.keys[endIndex + 1];
    const startMs = frameTimeMs(Math.min(startFrame, newStartFrame));
    const endMs = frameTimeMs(Math.max(endFrame, newEndFrame));
    if (!track || startIndex < 0 || endIndex <= startIndex ||
        stableReceiptJson(track.keys.slice(startIndex, endIndex + 1)) !== stableReceiptJson(selected))
      throw Error(label + '：选段已变更，请重新选择。');
    const invalid = selected.find(key => !isValidFrameTime(key.timeMs) || key.dialogueAnchorId ||
      key.curveToNext || key.interpolationToNext !== 'linear');
    if (invalid) throw Error(label + '：' + invalid.timeMs + ' ms 有锁点或非线性插值。');
    if ((!before && first.value !== last.value) || (before && (before.value !== first.value ||
        before.curveToNext || before.dialogueAnchorId ||
        frameTimeMs(newStartFrame) <= before.timeMs)))
      throw Error(label + '：起点会影响前键或相邻插值。');
    if (after && (after.value !== last.value || after.dialogueAnchorId || frameTimeMs(newEndFrame) >= after.timeMs))
      throw Error(label + '：终点会影响后键或相邻插值。');
    if (newStartFrame < 0 || startMs < input.startMs || endMs >= input.endMs)
      throw Error(label + (newStartFrame < 0 || startMs < input.startMs ? '：起点超出授权区间。' : '：终点超出授权区间。'));
    if (input.protectedRanges?.some(range => range.startMs <= endMs && range.endMs > startMs))
      throw Error(label + '：选段或目标范围与保护区间重叠。');
    const other = schedules.get(entry.layerId);
    if (other && other.start === startFrame && other.end === endFrame &&
        (other.offset !== entry.offsetFrames || other.frames !== frames))
      throw Error(label + '：同一选段的 X/Y 轴起点偏移和时长必须一致。');
    schedules.set(entry.layerId, { start: startFrame, end: endFrame, offset: entry.offsetFrames, frames });
    const target = { shotId, target: { kind: 'layer' as const, layerId: entry.layerId }, property: entry.property };
    const retime = (mode: 'move' | 'scale', amount: number) => {
      try {
        return retimeAnimationPropertyRange(edited, target, { startMs: movingStart, endMs: movingEnd, mode, frames: amount });
      } catch (error) {
        throw Error(label + '（' + movingStart + '–' + movingEnd + ' ms）：' + (error instanceof Error ? error.message : String(error)), { cause: error });
      }
    };
    // If shrinking, shrink before moving; if growing, move before growing
    // when moving left so an intermediate would not force a false collision.
    let movingStart = first.timeMs, movingEnd = last.timeMs;
    if (frames > endFrame - startFrame && entry.offsetFrames < 0) {
      edited = retime('move', entry.offsetFrames);
      movingStart = frameTimeMs(newStartFrame); movingEnd = frameTimeMs(endFrame + entry.offsetFrames);
    }
    if (frames !== endFrame - startFrame) {
      edited = retime('scale', frames);
      movingEnd = frameTimeMs(frameIndexForTimeMs(movingStart) + frames);
    }
    if (entry.offsetFrames && movingStart !== frameTimeMs(newStartFrame))
      edited = retime('move', entry.offsetFrames);
    const keys = edited.shots.find(row => row.id === shotId)!.layers.find(row => row.id === entry.layerId)!
      .shotMotion!.tracks.find(row => row.target.kind === 'layer' && row.property === entry.property)!.keys;
    member({ kind: 'position', id: entry.layerId, property: entry.property, mode,
      beforeMs: first.timeMs, afterMs: frameTimeMs(newStartFrame), beforeEndMs: last.timeMs, afterEndMs: frameTimeMs(newEndFrame) });
    results.push({ layerId: entry.layerId, property: entry.property,
      keys: keys.filter(key => key.timeMs >= frameTimeMs(newStartFrame) && key.timeMs <= frameTimeMs(newEndFrame)) });
  }
  const sounds = retimeOrdinaryGroupSound(base, edited, shotId, input, source, !!occurrence?.takeId);
  edited = sounds.project;
  const soundGroup = sounds.soundGroup;
  for (const row of sounds.nativeMembers) member(row);
  const remainingNative = input.nativeGroup?.members.filter(row => !sounds.nativeMembers.some(done => row.kind === 'generated-catch' && row.layerId === done.id));
  if (input.nativeGroup && (remainingNative?.length || input.nativeGroup.camera)) {
    const chosen = input.nativeGroup.anchor;
    const mapping = chosen ? ordinarySoundAnchorMapping(input.entries, {
      anchor: { layerId: chosen.layerId, property: chosen.property, timeMs: chosen.timeMs },
      eventMapping: chosen.eventMapping, clips: [], markers: [],
    }) : input.soundGroup ? ordinarySoundAnchorMapping(input.entries, input.soundGroup) : undefined;
    const result = planNativeGroupRetime(base, edited, shotId, { ...input, nativeGroup: { ...input.nativeGroup, members: remainingNative ?? [] } }, mapping &&
      frameIndexForTimeMs(mapping.afterMs) - frameIndexForTimeMs(mapping.beforeMs), undefined, project);
    edited = result.project;
    for (const row of result.members) member(row);
  }
  if (sounds.verifyBoundVisibility) verifyBoundCatchFinalVisibility(edited, shotId, sounds.nativeMembers);
  for (const row of soundGroup?.markers ?? []) member({ kind: 'marker', ...row,
    mode: input.soundGroup?.markerPolicies?.find(policy => policy.id === row.id)?.mode ?? 'follow' });
  for (const row of soundGroup?.clips ?? []) {
    const clip = shot.audioClips.find(clip => clip.id === row.id)!;
    member({ kind: 'audio', id: row.id, mode: row.mode, beforeMs: row.beforeMs, afterMs: row.afterMs,
      beforeEndMs: clip.endMs, afterEndMs: clip.endMs + row.afterMs - row.beforeMs });
  }
  for (const row of soundGroup?.layers ?? []) member({ kind: 'layer', id: row.id, mode: row.mode,
    beforeMs: row.beforeMs, afterMs: row.afterMs });
  if (edited === base) return { project, previewProject: base, entries: results, soundGroup, members };
  // The emitter's bytes may be unchanged while the final settled native
  // driver clock moves. Check the materialized occurrence before projecting
  // it back into a private Take (or directly returning the source edit).
  const alternate = edited.shots.find(row => row.id === shotId)!;
  assertUnchangedParticleDriverClocks(shot, alternate, '共同改时');
  if (!span || !occurrence || !sequence) return { project: edited, previewProject: edited, entries: results, soundGroup, members };
  const existing = set ?? { shotId, activeId: createId(), takes: [] };
  const prior = existing.takes.length ? existing.takes : [{ id: existing.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  const candidate = ProjectSchema.parse({ ...project,
    shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== shotId),
      { ...existing, takes: [...prior, { id: takeId, name: '错帧变速 ' + takeId, overrides: shotTakeOverrides(source, alternate) }] }],
    editorialSequences: project.editorialSequences!.map(row => row.id !== sequence.id ? row : {
      ...row, occurrences: row.occurrences.map(item => item.id !== occurrence.id ? item : { ...item, takeId }),
    }),
  });
  return { project: candidate, previewProject: edited, entries: results, takeId, soundGroup, members };
}
