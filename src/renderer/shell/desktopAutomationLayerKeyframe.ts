import {
  canInsertLayerRootMotion, editAnimationPropertyKey, findLayerMotionGraphic, frameIndexForTimeMs, isValidFrameTime,
  LayerMotionService, LayerService, readTargetAuthoredKeyValues, resolveStagePickOccurrence, stagePickTakeId, targetTracks, verifyStagePickTarget,
  type LayerMotionValues, type Project,
} from '../../domain';
import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { planCharacterTransformAmplitude } from '../../domain/services/CharacterAmplitudeService';
import { recordOrdinaryPopShake, planOrdinaryLayerPopShake, applySecondShakeRevision, planOrdinaryPositionComposition, applyOrdinaryPositionRangeRetime, planOrdinaryPositionGroupRetime, planOrdinaryTransformAmplitude } from '../../domain/ordinary-layer-performance';
import { saveEditorialSequence } from '../../domain/services/EditorialSequenceService';
import { insertIsolatedPlacementGuards, planLayerPointKeys } from '../../domain/services/LayerPointPlacement';
import { shotTakeOverrides } from '../../domain/services/RehearsalChanges';
import { editorProjectStore } from '../stores/EditorProjectStore';
import type { ProductionEdit } from '../../shared/desktop-automation-api';

type KeyframeCommand = Extract<ProductionEdit, { name: 'layer.keyframe' }>;
type RootProperty = keyof Extract<KeyframeCommand['edit'], { kind: 'upsert' }>['values'];
const { ownsValidatedSnapshot } = editorProjectStore;
const motion = new LayerMotionService({ ownsValidatedSnapshot });

/** Work in authored Shot-local frame times and root-relative values, independent of GUI playhead or selection. */
export function applyDesktopLayerKeyframe(
  project: Project,
  command: KeyframeCommand,
  context?: { projectId?: string; instanceId?: number; revision?: number },
): {
  project: Project; label: string; value: Record<string, unknown>;
} {
  const { shotId, layerId, edit } = command;
  if (edit.kind === 'place-points') {
    const location = edit.sequenceId || edit.occurrenceId
      ? { sequenceId: edit.sequenceId, occurrenceId: edit.occurrenceId }
      : undefined;
    const { shot: resolvedShot, occurrence } = resolveStagePickOccurrence(project, shotId, location);
    if (occurrence) {
      const outOfTrim = edit.keys.find(key => key.timeMs < occurrence.sourceInMs || key.timeMs >= occurrence.sourceOutMs);
      if (outOfTrim) {
        throw new Error(`${outOfTrim.timeMs} ms 不在指定出镜的裁切范围 [${occurrence.sourceInMs}, ${occurrence.sourceOutMs}) ms 内。`);
      }
    }
    const liveProjectId = context?.projectId ?? project.id;
    const liveInstanceId = context?.instanceId ?? 0;
    const throughCamera = edit.throughCamera ?? true;
    const baseContext = {
      projectId: liveProjectId,
      instanceId: liveInstanceId,
      shotId,
      layerId,
      sequenceId: occurrence?.sequenceId,
      occurrenceId: occurrence?.occurrenceId,
      takeId: stagePickTakeId(project, shotId, occurrence),
      throughCamera,
    };
    if (edit.expectedPick) {
      const matchedTimeMs = edit.keys.some(key => key.timeMs === edit.expectedPick!.timeMs)
        ? edit.expectedPick.timeMs
        : edit.keys[0]!.timeMs;
      const verified = verifyStagePickTarget(project, edit.expectedPick, { ...baseContext, timeMs: matchedTimeMs });
      if (!verified.valid) {
        throw new Error(`目标校验已失效（${verified.reason}），请重新点选后再落点。`);
      }
    }
    if (edit.expectedTakeId !== undefined || edit.expectedTimeMs !== undefined) {
      const matchedTimeMs = edit.expectedTimeMs !== undefined && edit.keys.some(key => key.timeMs === edit.expectedTimeMs)
        ? edit.expectedTimeMs
        : edit.keys[0]!.timeMs;
      const verified = verifyStagePickTarget(project, {
        projectId: liveProjectId,
        instanceId: liveInstanceId,
        shotId,
        layerId,
        timeMs: edit.expectedTimeMs ?? edit.keys[0]!.timeMs,
        sequenceId: edit.sequenceId,
        occurrenceId: edit.occurrenceId,
        takeId: edit.expectedTakeId ?? baseContext.takeId,
        throughCamera,
      }, { ...baseContext, timeMs: matchedTimeMs });
      if (!verified.valid) {
        throw new Error(`目标校验已失效（${verified.reason}），请重新点选后再落点。`);
      }
    }
    const sourceShot = project.shots.find(row => row.id === shotId);
    if (!sourceShot) throw new Error('找不到指定镜头。');
    const workingBase = occurrence
      ? { ...project, shots: project.shots.map(row => row.id === shotId ? resolvedShot : row) }
      : project;
    const keys = planLayerPointKeys(workingBase, shotId, layerId, edit.anchorLayerId, edit.keys, {
      stagePointSpace: edit.stagePointSpace,
      throughCamera,
    });
    const guarded = edit.isolateFrame
      ? insertIsolatedPlacementGuards(workingBase, shotId, layerId, keys)
      : workingBase;
    const applied = applyDesktopLayerKeyframe(guarded, { ...command, edit: { kind: 'upsert-many', keys } });
    if (!occurrence) {
      return { ...applied, label: '按接触点摆放动作', value: { ...applied.value, action: edit.kind, anchorLayerId: edit.anchorLayerId,
        ...(edit.isolateFrame ? { isolateFrame: true } : {}) } };
    }
    const sequence = project.editorialSequences?.find(row => row.id === occurrence.sequenceId);
    if (!sequence) throw new Error('找不到指定的剪辑序列。');
    const alternate = applied.project.shots.find(row => row.id === shotId)!;
    const existingSet = project.shotTakes?.find(row => row.shotId === shotId);
    const set = existingSet ?? { shotId, activeId: crypto.randomUUID(), takes: [] };
    const takes = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
    const takeId = crypto.randomUUID();
    const baseLabel = `接触点调整 · 第 ${occurrence.index} 段`;
    let name = baseLabel;
    for (let i = 2; takes.some(row => row.name === name); i += 1) name = `${baseLabel} ${i}`;
    const withTake: Project = {
      ...project,
      shotTakes: [
        ...(project.shotTakes ?? []).filter(row => row.shotId !== shotId),
        { ...set, takes: [...takes, { id: takeId, name, overrides: shotTakeOverrides(sourceShot, alternate) }] },
      ],
    };
    const nextProject = saveEditorialSequence(withTake, {
      ...sequence,
      occurrences: sequence.occurrences.map(row => row.id === occurrence.occurrenceId ? { ...row, takeId } : row),
    });
    return {
      ...applied,
      project: nextProject,
      label: '按接触点摆放动作',
      value: {
        ...applied.value,
        action: edit.kind,
        anchorLayerId: edit.anchorLayerId,
        occurrenceId: occurrence.occurrenceId,
        takeId,
        ...(edit.isolateFrame ? { isolateFrame: true } : {}),
      },
    };
  }
  if (edit.kind === 'retime-position-group') {
    if (!edit.entries.some(entry => entry.layerId === layerId)) throw Error('明确指定的对象不在组选段内。');
    const { kind: action, preview, ...input } = edit;
    const candidate = planOrdinaryPositionGroupRetime(project, shotId, input);
    return { project: preview ? project : candidate.project, label: input.soundGroup ? '动作与指定拟音共同平移' : '错帧与组选段变速',
      value: { shotId, layerId, action, preview: !!preview, occurrenceId: input.occurrenceId,
        takeId: preview ? undefined : candidate.takeId, entries: candidate.entries, members: candidate.members, ...(candidate.soundGroup && { soundGroup: candidate.soundGroup }) } };
  }
  if (edit.kind === 'refine-character-amplitude') {
    const { kind: action, preview, followKey, ...input } = edit;
    const plan = planCharacterTransformAmplitude(project, shotId, layerId, input);
    let key: string | undefined;
    if (plan.followLayerIds.length) {
      // In a batch, earlier edits change the candidate before the store revision advances.
      const shot = plan.previewProject.shots.find(row => row.id === shotId)!;
      const byId = new Map(shot.layers.map(row => [row.id, row]));
      const linked = new Set([layerId, ...plan.followLayerIds]);
      for (const id of linked) {
        const layer = byId.get(id);
        if (layer?.parentLayerId) linked.add(layer.parentLayerId);
        for (const parent of layer?.parentKeys ?? []) if (parent.parentLayerId) linked.add(parent.parentLayerId);
      }
      key = bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson({
        context, projectId: project.id, shotId, layerId, input, followLayerIds: plan.followLayerIds,
        layers: shot.layers.filter(row => linked.has(row.id)),
        events: shot.timelineEvents.filter(event => event.layerId && linked.has(event.layerId)),
      }))));
    }
    if (!preview && key !== followKey)
      throw Error('请预览幅度并确认随动挂件。');
    return { project: preview ? project : plan.project, label: '精修角色属性幅度',
      value: { shotId, layerId, action, preview: !!preview, occurrenceId: input.occurrenceId,
        entries: plan.entries, followLayerIds: plan.followLayerIds, followKey: key, takeId: preview ? undefined : plan.takeId } };
  }
  if (edit.kind === 'refine-amplitude') {
    const { kind: action, preview, ...input } = edit;
    const plan = planOrdinaryTransformAmplitude(project, shotId, layerId, input);
    return { project: preview ? project : plan.project, label: '精修普通属性幅度',
      value: { shotId, layerId, action, preview: !!preview, occurrenceId: input.occurrenceId,
        keys: plan.keys, takeId: preview ? undefined : plan.takeId } };
  }
  if (edit.kind === 'retime-position-range') {
    const candidate = applyOrdinaryPositionRangeRetime(project, shotId, layerId, edit);
    return { project: edit.preview ? project : candidate, label: '调整普通图片属性选段',
      value: { shotId, layerId, action: edit.kind, preview: !!edit.preview, mode: edit.mode,
        keys: candidate.shots.find(row => row.id === shotId)!.layers.find(row => row.id === layerId)!
          .shotMotion!.tracks.find(row => row.property === edit.property && row.target.kind === 'layer')!.keys } };
  }
  if (edit.kind === 'compose-position') {
    const plan = planOrdinaryPositionComposition(project, shotId, layerId, edit);
    const transform = plan.keys.length ? applyDesktopLayerKeyframe(project, { ...command,
      edit: { kind: 'upsert-many', keys: plan.keys } }).project : project;
    const layers = new LayerService();
    const candidate = (plan.visibilityKeys ?? []).reduce((draft, key) =>
      layers.setVisibilityAtTime(draft, shotId, layerId, key.timeMs, key.visible), transform);
    return { project: edit.preview ? project : candidate, label: '组合普通图片动作',
      value: { shotId, layerId, action: edit.kind, ...plan, preview: !!edit.preview } };
  }
  if (edit.kind === 'author-pop-shake') {
    const plan = planOrdinaryLayerPopShake(project, shotId, layerId, edit);
    const next = applyDesktopLayerKeyframe(project, { ...command, edit: { kind: 'upsert-many', keys: plan.keys } });
    const withHold = plan.holdBeforeStart ? applyDesktopLayerKeyframe(next.project, {
      ...command, edit: { kind: 'easing', ...plan.holdBeforeStart, curve: { kind: 'preset', easing: 'step' } },
    }).project : next.project;
    const { kind: action, ...parameters } = edit;
    const recorded = recordOrdinaryPopShake(withHold, shotId, layerId, parameters, plan.phases.secondShake[0]!);
    return { ...next, project: recorded.project, label: '生成图片弹入双抖演出', value: {
      ...next.value, action, phases: plan.phases, secondShakeReceipt: recorded.receipt,
    } };
  }

  if (edit.kind === 'revise-second-shake') {
    const candidate = applySecondShakeRevision(project, shotId, layerId, edit.receipt, edit.amplitude);
    return { project: edit.preview ? project : candidate.project, label: '仅返工图片第二抖', value: {
      shotId, layerId, action: edit.kind, timeDomain: 'shot-local', preview: !!edit.preview, keys: candidate.keys,
      ...(!edit.preview && { secondShakeReceipt: candidate.receipt }),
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
          result = editAnimationPropertyKey(result, { shotId, target, property, keyTimeMs: timeMs }, { value }, ownsValidatedSnapshot);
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
          : { interpolationToNext: edit.curve.easing, curveToNext: undefined }, ownsValidatedSnapshot);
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
