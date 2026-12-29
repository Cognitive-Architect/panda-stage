import type { Project } from '../../domain';
import { createCharacterPartAnimationClip } from '../../domain/character-part-animation';
import { characterBoneCompositeKeyTimes, characterBonePoseValues } from '../../domain/services/CharacterBoneService';
import { CharacterNodeMotionService, characterNodeCompositeKeyTimes, characterNodeMotionValues,
  characterNodeRelativeMotionValues } from '../../domain/services/CharacterNodeMotionService';
import { CharacterMotionService, characterCompositeKeyTimes, characterMotionValues,
  characterPartAppearanceValues } from '../../domain/services/CharacterMotionService';
import { planMappedCharacterMotion, suggestCharacterMotionMapping } from '../../domain/services/CharacterMotionMappingService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];
type PartKey = Extract<Command, { name: 'character.part.keyframe' }>;
const motion = new CharacterMotionService();

export function readNodeMotion(project: Project, input: { shotId: string; layerId: string; timeMs: number; boneId?: string }) {
  const { shotId, layerId, timeMs, boneId } = input;
  const shot = project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  if (!layer || !shot || timeMs >= shot.durationMs) throw new Error('Choose a playable shot time and existing layer.');
  if (boneId) return { clock: 'shot', timesMs: characterBoneCompositeKeyTimes(layer, boneId),
    base: characterBonePoseValues(project, { shotId, layerId, boneId, timeMs, autoKey: false }),
    relative: characterBonePoseValues(project, { shotId, layerId, boneId, timeMs, autoKey: true }) };
  const address = { shotId, layerId, nodeId: 'face' as const, timeMs };
  return { clock: 'shot', timesMs: characterNodeCompositeKeyTimes(layer, 'face'),
    base: characterNodeMotionValues(project, { ...address, autoKey: false }),
    relative: characterNodeRelativeMotionValues(project, address),
    effective: characterNodeMotionValues(project, { ...address, autoKey: true }) };
}

export function editFaceMotion(project: Project, { shotId, layerId, edit }: Extract<Command, { name: 'character.face.keyframe' }>) {
  const node = new CharacterNodeMotionService();
  const target = { shotId, layerId, nodeId: 'face' as const };
  switch (edit.kind) {
    case 'upsert': return node.apply(project, { ...target, autoKey: true, timeMs: edit.timeMs, keySpace: edit.space }, edit.values);
    case 'delete': return node.deleteCompositeKey(project, { ...target, timeMs: edit.timeMs });
    case 'move': return node.retimeCompositeKey(project, { ...target, fromTimeMs: edit.fromTimeMs, toTimeMs: edit.toTimeMs });
    case 'copy': {
      const source = readNodeMotion(project, { shotId, layerId, timeMs: edit.fromTimeMs });
      if (!source.timesMs.includes(edit.fromTimeMs) || !source.effective) throw new Error('No authored face key.');
      return node.pasteCompositePose(project, { ...target, targetTimeMs: edit.toTimeMs, pose: source.effective });
    }
    case 'easing':
      return node.setCompositeKeyEasing(project, { ...target, timeMs: edit.timeMs, interpolationToNext: edit.easing });
  }
}

export function readPartMotion(project: Project, input: Pick<PartKey, 'shotId' | 'layerId' | 'partId'> & { timeMs: number }) {
  const { shotId, layerId, partId, timeMs } = input;
  const shot = project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  if (!layer || !shot || timeMs >= shot.durationMs) throw new Error('Choose an existing layer and a playable shot time.');
  const address = { shotId, layerId, partId, timeMs, actionEdit: null, autoKey: true };
  const basis = createCharacterPartAnimationClip(project, shotId, layerId).adaptiveBasis;
  return { shotId, layerId, partId, timeMs, clock: 'shot', timesMs: characterCompositeKeyTimes(layer, partId),
    pivot: basis.parts.find(part => part.target.partId === partId)?.pivot,
    characterCenter: basis.fixedCharacterCenter,
    values: characterMotionValues(project, address), appearance: characterPartAppearanceValues(project, address) };
}

export function editPartMotion(project: Project, { shotId, layerId, partId, edit }: PartKey) {
  const address = { shotId, layerId, partId, actionEdit: null, editScope: 'instance' as const, autoKey: true };
  switch (edit.kind) {
    case 'pivot': return motion.recalibratePivot(project, address, edit.pivot);
    case 'upsert': return motion.apply(project, { ...address, timeMs: edit.timeMs }, edit.values);
    case 'upsert-many':
      return edit.keys.reduce((draft, { timeMs, values }) => motion.apply(draft, { ...address, timeMs, forceShotKey: true }, values), project);
    case 'appearance': return motion.editPartAppearance(project, { ...address, timeMs: edit.timeMs,
      appearance: { visible: edit.visible, opacity: edit.opacity } });
    case 'delete': return motion.deleteCompositeKey(project, { ...address, timeMs: edit.timeMs });
    case 'move': return motion.retimeCompositeKeys(project, { ...address, fromTimesMs: edit.fromTimesMs, deltaFrames: edit.deltaFrames });
    case 'copy': {
      const source = readPartMotion(project, { ...address, timeMs: edit.fromTimeMs });
      if (!source.timesMs.includes(edit.fromTimeMs)) throw new Error('No authored part key at this time.');
      return motion.pasteCompositePose(project, { ...address, targetTimeMs: edit.toTimeMs, pose: source.values });
    }
    case 'easing': return motion.setCompositeKeyEasing(project, { ...address, timeMs: edit.timeMs, interpolationToNext: edit.easing });
  }
}

export function prepareMotionMapping(project: Project, command: Extract<Command, { name: 'motion.mapping.plan' | 'motion.mapping.apply' }>) {
  const { shotId, layerId, sourceCharacterId, sourceActionId, startMs } = command;
  const source = project.characters.find(item => item.id === sourceCharacterId);
  const action = source?.actions?.find(item => item.id === sourceActionId);
  const layer = project.shots.find(item => item.id === shotId)?.layers.find(item => item.id === layerId);
  const id = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const target = project.characters.find(item => item.id === id);
  if (source?.mode !== 'adaptive-parts' || target?.mode !== 'adaptive-parts' || !action || !('kind' in action)) throw new Error('Choose a layered action and target character.');
  const saved = target.motionMappings?.find(row => row.sourceCharacterId === source.id && row.sourceActionId === action.id);
  const rules = command.rules ?? saved?.rules ?? suggestCharacterMotionMapping(source, action, target);
  // Legacy Part-only placement omits this side from application, not persistence.
  const applyBones = command.rules === undefined || command.boneRules !== undefined;
  const { project: next, previewProject, actionId, eventId, ...plan } = planMappedCharacterMotion(project, shotId, layerId, startMs,
    { sourceCharacterId, sourceActionId, sourceOccurrence: command.sourceOccurrence, sourceRange: command.sourceRange, placementScope: command.placementScope,
      rules, boneRules: command.boneRules, applyBones, overlapPolicy: command.overlapPolicy });
  if (command.name === 'motion.mapping.apply' && plan.sourcePivotRecalibrations.length && command.confirmRecalibratedPivot !== true) {
    throw new Error('源动作的手调支点不能直接套给不同身材，请确认目标支点校准再采纳。');
  }
  if (command.name === 'motion.mapping.apply' && !command.allowPartial && plan.skippedSourceBoneProperties.length) {
    const properties = [...new Set(plan.skippedSourceBoneProperties.map(row => row.property))].join(', ');
    throw new Error(`Requested bone channels were skipped (${properties}). ${plan.boneMappingWarnings.join(' ')}`);
  }
  void previewProject;
  return { project: next, receipt: { ...plan, rules }, actionId, eventId };
}
