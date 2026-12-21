import {
  canInsertLayerRootMotion, editAnimationPropertyKey, findLayerMotionGraphic, frameIndexForTimeMs, isValidFrameTime,
  LayerMotionService, readTargetAuthoredKeyValues, targetTracks, type LayerMotionValues, type Project,
} from '../../domain';
import { captureSecondShake, planOrdinaryLayerPopShake, planSecondShakeRevision } from '../../domain/ordinary-layer-performance';
import { planLayerPointKeys } from '../../domain/services/LayerPointPlacement';
import type { ProductionEdit } from '../../shared/desktop-automation-api';

type KeyframeCommand = Extract<ProductionEdit, { name: 'layer.keyframe' }>;
type RootProperty = keyof Extract<KeyframeCommand['edit'], { kind: 'upsert' }>['values'];
const motion = new LayerMotionService();

/** Work in authored Shot-local frame times and root-relative values, independent of GUI playhead or selection. */
export function applyDesktopLayerKeyframe(project: Project, command: KeyframeCommand): {
  project: Project; label: string; value: Record<string, unknown>;
} {
  const { shotId, layerId, edit } = command;
  if (edit.kind === 'place-points') {
    const keys = planLayerPointKeys(project, shotId, layerId, edit.anchorLayerId, edit.keys);
    const next = applyDesktopLayerKeyframe(project, { ...command, edit: { kind: 'upsert-many', keys } });
    return { ...next, label: '按接触点摆放动作', value: { ...next.value, action: edit.kind, anchorLayerId: edit.anchorLayerId } };
  }
  if (edit.kind === 'author-pop-shake') {
    const plan = planOrdinaryLayerPopShake(project, shotId, layerId, edit);
    const next = applyDesktopLayerKeyframe(project, { ...command, edit: { kind: 'upsert-many', keys: plan.keys } });
    const withHold = plan.holdBeforeStart ? applyDesktopLayerKeyframe(next.project, {
      ...command, edit: { kind: 'easing', ...plan.holdBeforeStart, curve: { kind: 'preset', easing: 'step' } },
    }).project : next.project;
    return { ...next, project: withHold, label: '生成图片弹入双抖演出', value: {
      ...next.value, action: edit.kind, phases: plan.phases,
      secondShakeReceipt: captureSecondShake(withHold, shotId, layerId, plan.phases.secondShake[0]!, edit.shakeFrames),
    } };
  }

  if (edit.kind === 'revise-second-shake') {
    const keys = planSecondShakeRevision(project, shotId, layerId, edit.receipt, edit.amplitude);
    const next = edit.preview ? project : applyDesktopLayerKeyframe(project, {
      ...command, edit: { kind: 'replace-authored', keys },
    }).project;
    return { project: next, label: '仅返工图片第二抖', value: {
      shotId, layerId, action: edit.kind, timeDomain: 'shot-local', preview: !!edit.preview, keys,
      ...(!edit.preview && {
        secondShakeReceipt: captureSecondShake(next, shotId, layerId, edit.receipt.startFrame, edit.receipt.shakeFrames),
      }),
    } };
  }

  if (edit.kind === 'replace-authored' || edit.kind === 'upsert-many') {
    if (edit.kind === 'replace-authored') {
      const shot = project.shots.find(candidate => candidate.id === shotId);
      const layer = shot?.layers.find(candidate => candidate.id === layerId);
      if (!shot || !layer) throw new Error('Layer not found in the specified Shot.');
      const tracks = layer.shotMotion?.tracks ?? [];
      for (const { timeMs, expectedValues } of edit.keys) {
        const actual = readTargetAuthoredKeyValues(tracks, { kind: 'layer', layerId }, timeMs);
        for (const property of Object.keys(expectedValues) as RootProperty[]) {
          if (actual?.[property] !== expectedValues[property]) {
            throw new Error(`F${frameIndexForTimeMs(timeMs)} 的 ${property} 原生键已变化或不存在；未改动任何关键帧。`);
          }
        }
      }
    }
    // Compose the existing domain edits in memory. The outer formal edit validates
    // and publishes the result once; any rejected point leaves the whole request unchanged.
    const next = edit.keys.reduce((draft, { timeMs, values }) => applyDesktopLayerKeyframe(draft, {
      ...command, edit: { kind: 'upsert', timeMs, values },
    }).project, project);
    return { project: next, label: '批量编辑图层关键帧', value: {
      shotId, layerId, action: edit.kind, timeDomain: 'shot-local', requestedKeyCount: edit.keys.length,
    } };
  }
  const shot = project.shots.find(candidate => candidate.id === shotId);
  const layer = shot?.layers.find(candidate => candidate.id === layerId);
  if (!shot || !layer) throw new Error('Layer not found in the specified Shot.');
  if (shot.backgroundLayerId === layerId || layer.locked) throw new Error('A background or locked Layer cannot be keyframed.');
  const target = edit.kind === 'easing' && edit.trackTarget ? edit.trackTarget : { kind: 'layer' as const, layerId };
  if (target.layerId !== layerId) throw new Error('The property target must belong to this layer.');
  if (target.kind === 'layer' && !canInsertLayerRootMotion(shot, layer) && !findLayerMotionGraphic(project, layer)) {
    throw new Error('This Layer does not support native root motion keys.');
  }
  const tracks = targetTracks(layer.shotMotion?.tracks ?? [], target);
  const timeMs = 'toTimeMs' in edit ? edit.toTimeMs : edit.timeMs;
  const fromTimeMs = 'fromTimeMs' in edit ? edit.fromTimeMs : undefined;
  const valid = (ms: number) => isValidFrameTime(ms) && ms <= shot.durationMs;
  if (!valid(timeMs) || (fromTimeMs !== undefined && !valid(fromTimeMs))) {
    throw new Error('Keyframe times must be valid Shot-local frames within the Shot.');
  }
  const address = { shotId, layerId, timeMs };
  const anchoredAt = (ms: number) => tracks.some(track =>
    track.keys.some(key => key.timeMs === ms && key.dialogueAnchorId));
  const ownsDialogue = 'Use the dialogue anchor workflow to move or remove linked keyframes.';

  let result = project;
  switch (edit.kind) {
    case 'upsert': {
      const missing: Partial<LayerMotionValues> = {};
      for (const property of Object.keys(edit.values) as RootProperty[]) {
        const value = edit.values[property];
        if (value === undefined) continue;
        const key = tracks.find(track => track.property === property)?.keys.find(key => key.timeMs === timeMs);
        if (key) {
          // The curve panel seam preserves existing outgoing curves and dialogue ownership.
          result = editAnimationPropertyKey(result, { shotId, target, property, keyTimeMs: timeMs }, { value });
        } else {
          missing[property] = value;
        }
      }
      if (Object.keys(missing).length) {
        if (anchoredAt(timeMs)) throw new Error('Cannot add a new unlinked property to a dialogue-anchored frame.');
        // Native sparse pose insertion materializes an explicit key even for a neutral value.
        result = motion.pastePoseSnapshot(result, address, missing);
      }
      break;
    }
    case 'hold':
      if (tracks.some(track => track.keys.some(key => key.dialogueAnchorId &&
        key.timeMs >= edit.fromTimeMs && key.timeMs < edit.toTimeMs))) throw new Error(ownsDialogue);
      result = motion.holdMotion(project, { shotId, layerId, fromTimeMs: edit.fromTimeMs, toTimeMs: edit.toTimeMs });
      break;
    case 'move':
      if (edit.fromTimeMs !== edit.toTimeMs && anchoredAt(edit.fromTimeMs)) throw new Error(ownsDialogue);
      result = motion.retimeKey(project, { shotId, layerId, fromTimeMs: edit.fromTimeMs, toTimeMs: edit.toTimeMs });
      break;
    case 'copy':
      if (tracks.some(track => track.keys.some(key => key.timeMs === timeMs))) {
        throw new Error('The destination already has root keys. Choose an empty frame.');
      }
      result = motion.pasteKeys(project, { shotId, layerId, fromTimeMs: edit.fromTimeMs, toTimeMs: edit.toTimeMs });
      break;
    case 'delete':
      if (anchoredAt(timeMs)) throw new Error(ownsDialogue);
      result = motion.deleteKey(project, address);
      break;
    case 'easing': {
      const track = tracks.find(candidate => candidate.property === edit.property);
      const index = track?.keys.findIndex(key => key.timeMs === timeMs) ?? -1;
      if (!track || index < 0 || index >= track.keys.length - 1) {
        throw new Error('The property key has no outgoing curve at this frame.');
      }
      result = editAnimationPropertyKey(project, { shotId, target, property: edit.property, keyTimeMs: timeMs },
        edit.curve.kind === 'bezier' ? { curveToNext: { bezier: edit.curve.bezier } }
          : { interpolationToNext: edit.curve.easing, curveToNext: undefined });
      break;
    }
  }
  const storedLayer = result.shots.find(candidate => candidate.id === shotId)!.layers.find(candidate => candidate.id === layerId)!;
  const storedTracks = storedLayer.shotMotion?.tracks ?? [];
  const keyValues = readTargetAuthoredKeyValues(storedTracks, target, timeMs);
  return {
    project: result, label: '编辑图层关键帧',
    value: { shotId, layerId, action: edit.kind, timeDomain: 'shot-local', frame: frameIndexForTimeMs(timeMs), timeMs,
      ...(fromTimeMs === undefined ? {} : { fromTimeMs }), keyValues,
      ...(edit.kind === 'easing' ? { property: edit.property, trackTarget: target,
        key: targetTracks(storedTracks, target).find(track => track.property === edit.property)?.keys.find(key => key.timeMs === timeMs) } : {}) },
  };
}
