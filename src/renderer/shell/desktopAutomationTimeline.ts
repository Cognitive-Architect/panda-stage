import { applyDiscretePropertyKeyMove, copyDiscretePropertyKeys, pasteDiscretePropertyKeys,
  planDiscretePropertyKeyMove, planDiscretePropertyKeyScale } from '../../domain/services/DiscretePropertyKeyService';
import { isValidFrameTime } from '../../domain/timeline/frame-grid';
import { userMotionPresetRange } from '../../domain/user-motion-presets';
import { characterBoneCompositeKeyTimes, characterBonePoseValues } from '../../domain/services/CharacterBoneService';
import { applyClipGroupMove, planClipGroupMove } from '../../domain/services/TimelineClipGroupService';
import { CharacterBoneService, LayerMotionService, TimelineEventBatchService, characterBoneTargetRef,
  deleteUserMotionPreset, renameUserMotionPreset, readTargetAuthoredKeyValues, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const bones = new CharacterBoneService();
const motion = new LayerMotionService();
const timeline = new TimelineEventBatchService();
type Command<Name extends DesktopAutomationRendererRequest['command']['name']> = Extract<DesktopAutomationRendererRequest['command'], { name: Name }>;

export function applyDesktopBoneKey(project: Project, command: Command<'character.bone.keyframe'>) {
  const { shotId, layerId, boneId, edit } = command;
  const target = { shotId, layerId, boneId };
  let next: Project;
  const timeMs = 'toTimeMs' in edit ? edit.toTimeMs : edit.timeMs;
  if (edit.kind === 'upsert') next = bones.applyBonePose(project, { ...target, timeMs, autoKey: true, forceWrite: true }, edit.values);
  else if (edit.kind === 'copy') {
    const layer = project.shots.find(item => item.id === shotId)?.layers.find(item => item.id === layerId);
    if (!layer || !characterBoneCompositeKeyTimes(layer, boneId).includes(edit.fromTimeMs)) throw new Error('No authored bone key.');
    const pose = characterBonePoseValues(project, { ...target, timeMs: edit.fromTimeMs, autoKey: true });
    next = bones.pasteBonePose(project, { ...target, targetTimeMs: timeMs, pose });
  } else if (edit.kind === 'easing') next = bones.setBoneKeyEasing(project, { ...target, timeMs, interpolationToNext: edit.easing });
  else if (edit.kind === 'move') next = bones.retimeBoneKey(project, { ...target, fromTimeMs: edit.fromTimeMs, toTimeMs: timeMs });
  else next = bones.deleteBoneKey(project, { ...target, timeMs });
  const tracks = next.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId)?.shotMotion?.tracks ?? [];
  return { project: next, label: '编辑骨骼关键帧', value: { ...target, timeMs, timeDomain: 'shot-local',
    keyValues: readTargetAuthoredKeyValues(tracks, characterBoneTargetRef(layerId, boneId), timeMs) } };
}

export function prepareDesktopKeyRetime(project: Project, command: Command<'timeline.keys.retime.plan' | 'timeline.keys.retime.apply'>) {
  const { shotId, keys, edit, conflictPolicy } = command;
  const shot = project.shots.find(item => item.id === shotId);
  if (!shot || keys.some(key => !isValidFrameTime(key.timeMs) || key.timeMs > shot.durationMs)) {
    throw new Error('The Shot or one selected key is outside the formal frame grid.');
  }
  const scope = { shotId, keys, conflictPolicy };
  if (edit.kind === 'copy') {
    const clipboard = copyDiscretePropertyKeys(project, scope);
    const { project: candidate, remappedKeys, replacedKeys } = pasteDiscretePropertyKeys(project, {
      shotId, clipboard, targetTimeMs: edit.targetTimeMs, targetLayerId: edit.targetLayerId, conflictPolicy,
    });
    return { project: candidate, value: { edit, remappedKeys, plan: { replacedKeys } } };
  }
  if (edit.kind === 'scale' && (!isValidFrameTime(edit.anchorTimeMs) || edit.anchorTimeMs > shot.durationMs)) {
    throw new Error('The retime anchor must be on the Shot frame grid.');
  }
  const plan = edit.kind === 'move' ? planDiscretePropertyKeyMove(project, { ...scope, deltaFrames: edit.deltaFrames })
    : planDiscretePropertyKeyScale(project, { ...scope, anchorTimeMs: edit.anchorTimeMs, scaleFactor: edit.scaleFactor });
  // Run the same pure domain validation on the preview candidate as on a commit;
  // a plan can therefore never silently miss timing-dependent value constraints.
  const computed = applyDiscretePropertyKeyMove(project, plan);
  return { project: computed.project, value: { edit, plan, remappedKeys: computed.remappedKeys } };
}

export function planDesktopTimelineClipGroup(project: Project, command: Command<'timeline.clip-group.plan' | 'timeline.clip-group.apply'>) {
  return planClipGroupMove(project, command);
}

export function applyDesktopTimelineClipGroup(project: Project, command: Command<'timeline.clip-group.apply'>) {
  const plan = planDesktopTimelineClipGroup(project, command);
  if ((command.expectedEffectiveDeltaMs !== undefined || plan.clamped) && command.expectedEffectiveDeltaMs !== plan.effectiveDeltaMs) {
    throw new Error('Use timeline.clip-group.plan and pass its exact effectiveDeltaMs as expectedEffectiveDeltaMs when clamped.');
  }
  const next = applyClipGroupMove(project, plan);
  const before = project.shots.find(shot => shot.id === plan.shotId)!;
  const after = next.shots.find(shot => shot.id === plan.shotId)!;
  const oldAudio = new Set(before.audioClips.map(clip => clip.id));
  return { project: next, value: { plan, createdAudioClipIds: after.audioClips.filter(clip => !oldAudio.has(clip.id)).map(clip => clip.id) } };
}

export function planDesktopShift(project: Project, input: Command<'timeline.shift.plan' | 'timeline.shift.apply'>) {
  const spans = input.layerMotionSpans ?? [];
  if (new Set(spans.map(span => span.id)).size !== spans.length) throw new Error('Duplicate motion span ID.');
  return timeline.planCrossTypeShift(project, input);
}

export function applyDesktopShift(project: Project, input: Command<'timeline.shift.apply'>) {
  const plan = planDesktopShift(project, input);
  if (plan.skipped.length) throw new Error('Review skipped entries in timeline.shift.plan and select a valid subset.');
  return { project: timeline.applyCrossTypeShift(project, input), label: '同步平移时间轴选区', value: { plan } };
}

export function planDesktopTimelineGap(project: Project, input: Command<'timeline.gap.plan' | 'timeline.gap.apply'>) {
  const { shotId, layerIds } = input;
  const shot = project.shots.find(value => value.id === shotId);
  if (!shot || layerIds?.some(id => !shot.layers.some(layer => layer.id === id))) {
    throw new Error('The specified Shot or one of its Layers is missing.');
  }
  return timeline.planInsertGap(project, input);
}

export function applyDesktopTimelineGap(project: Project, command: Command<'timeline.gap.apply'>) {
  const plan = planDesktopTimelineGap(project, command);
  if (plan.needsShotExtension && command.extensionToMs !== plan.extensionToMs) {
    throw new Error('Use timeline.gap.plan and specify its exact extensionToMs to extend this Shot.');
  }
  const next = timeline.applyInsertGap(project, command, { extensionToMs: command.extensionToMs ?? null });
  return { project: next, label: '时间轴插入留白', value: { plan } };
}

export function planDesktopMotionPreset(project: Project, command: Command<'motion-preset.plan'>) {
  const { layerId, shotId, presetId, timeMs } = command;
  const candidate = applyDesktopMotionPreset(project, { ...command, name: 'motion-preset.apply' }).project;
  const shot = candidate.shots.find(item => item.id === shotId)!;
  const preset = candidate.userMotionPresets!.find(item => item.id === presetId)!;
  const range = userMotionPresetRange(preset, timeMs, shot.durationMs);
  const tracks = shot.layers.find(layer => layer.id === layerId)!.shotMotion!.tracks
    .filter(track => track.target.kind === 'layer' && preset.tracks.some(item => item.property === track.property))
    .map(({ property, keys }) => ({ property, keys: keys.filter(key => key.timeMs >= timeMs) }));
  return { presetId, layerId, shotId, startMs: timeMs, ...range, tracks };
}

export function applyDesktopMotionPreset(project: Project, command: Command<
  'motion-preset.save' | 'motion-preset.apply' | 'motion-preset.rename' | 'motion-preset.delete'
>): { project: Project; label: string; value: { presetId: string; layerId?: string } } {
  switch (command.name) {
    case 'motion-preset.save': {
      const next = motion.saveUserMotionPreset(project, { ...command, name: command.title });
      const id = command.replaceId ?? next.userMotionPresets?.at(-1)?.id;
      if (!id) throw new Error('The motion preset was not saved.');
      return { project: next, label: '保存运动预设', value: { presetId: id } };
    }
    case 'motion-preset.apply':
      return { project: motion.applyUserMotionPreset(project, command, command.presetId, { allowOrdinaryRoot: true }),
        label: '应用运动预设', value: { presetId: command.presetId, layerId: command.layerId } };
    case 'motion-preset.rename':
      return { project: renameUserMotionPreset(project, command.presetId, command.title),
        label: '重命名运动预设', value: { presetId: command.presetId } };
    case 'motion-preset.delete':
      return { project: deleteUserMotionPreset(project, command.presetId, command.detachRecipeReferences ?? false),
        label: '删除运动预设', value: { presetId: command.presetId } };
  }
}
