import { deleteCharacterBodyPose, planCharacterBodyPose, saveCharacterBodyPose, saveCharacterBodyPoseAsAction, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];
type PosePlan = Extract<Command, { name: 'character.body-pose.plan' | 'character.body-pose.apply' }>;
type PoseEdit = Extract<Command, {
  name: 'character.body-pose.save' | 'character.body-pose.apply' | 'character.body-pose.delete' | 'character.body-pose.action';
}>;

export function planDesktopBodyPose(project: Project, command: PosePlan) {
  return planCharacterBodyPose(project, {
    shotId: command.shotId, layerId: command.layerId, timeMs: command.timeMs,
    autoKey: command.editMode === 'keyframe',
  }, command.poseId, { mirrorX: command.mirrorX, partIds: command.partIds, boneIds: command.boneIds,
    partMap: command.partMap, boneMap: command.boneMap, properties: command.properties, privateAction: command.privateAction });
}

export function applyDesktopBodyPose(project: Project, command: PoseEdit) {
  const { shotId, layerId, timeMs } = command;
  const address = { shotId, layerId, timeMs };
  if (command.name === 'character.body-pose.delete') {
    return { project: deleteCharacterBodyPose(project, address, command.poseId),
      value: { ...address, poseId: command.poseId } };
  }
  if (command.name === 'character.body-pose.apply') {
    const { project: updated, ...details } = planDesktopBodyPose(project, command);
    return { project: updated,
      value: { ...address, poseId: command.poseId, editMode: command.editMode, ...details } };
  }
  if (command.name === 'character.body-pose.action') {
    const actionId = crypto.randomUUID();
    const source = command.source.kind === 'pose' ? { ...command.source, placement: command.source } : command.source;
    const next = saveCharacterBodyPoseAsAction(project, address, source, command.title, () => actionId);
    const layer = next.shots.find(shot => shot.id === shotId)?.layers.find(item => item.id === layerId);
    const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    const action = next.characters.find(item => item.id === characterId)?.actions?.find(item => item.id === actionId);
    return { project: next, value: { ...address, actionId, mode: source.kind,
      ...(action && 'captureSource' in action && action.captureSource ? { captureSource: action.captureSource } : {}) } };
  }
  const poseId = crypto.randomUUID();
  const partIds = [...new Set(command.partIds ?? [])];
  const updated = saveCharacterBodyPose(project, { ...address, boneIds: command.boneIds }, command.title, partIds, () => poseId);
  const source = project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId)?.source;
  const character = source?.kind === 'character'
    ? updated.characters.find(item => item.id === source.characterId) : undefined;
  const pose = character?.mode === 'adaptive-parts' ? character.bodyPoses?.find(item => item.id === poseId) : undefined;
  if (!character || !pose) throw new Error('The saved pose could not be resolved.');
  const savedParts = pose.parts.map(part => part.partId);
  return { project: updated,
    value: { ...address, poseId, characterId: character.id, name: pose.name, partIds: savedParts,
      boneIds: (pose.bones ?? []).map(bone => bone.boneId), omittedPartIds: partIds.filter(id => !savedParts.includes(id)) } };
}
