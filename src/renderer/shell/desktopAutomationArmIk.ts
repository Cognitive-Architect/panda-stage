import { resolveCharacterArmChains, type Project } from '../../domain';
import { characterArmTipOnStage, deleteCharacterArmChain, planCharacterArmIk,
  renameCharacterArmChain, saveCharacterArmChain } from '../../domain/services/CharacterArmIkService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];

export function prepareDesktopArmIk(project: Project, command: Extract<Command, {
  name: 'character.arm-ik.plan' | 'character.arm-ik.apply';
}>) {
  const { shotId, layerId, timeMs, chainId, stagePoint } = command;
  const address = { shotId, layerId, timeMs };
  const initialTip = characterArmTipOnStage(project, address, chainId);
  const staged = planCharacterArmIk(project, address, stagePoint, undefined, chainId);
  return { project: staged.project, value: { ...address, chainId, stagePoint, initialTip, achievedTip: staged.tip,
    residualPx: Math.hypot(stagePoint.x - staged.tip.x, stagePoint.y - staged.tip.y), jointAnglesDeg: staged.jointAnglesDeg,
    changed: staged.project !== project } };
}

export function applyDesktopArmChain(project: Project, command: Extract<Command, { name: 'character.arm-chain.edit' }>) {
  const { shotId, layerId, timeMs, edit } = command;
  const address = { shotId, layerId, timeMs };
  const source = project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId)?.source;
  const character = source?.kind === 'character' ? project.characters.find(item => item.id === source.characterId) : undefined;
  if (character?.mode !== 'adaptive-parts') throw new Error('The addressed object is not an Adaptive Parts Character.');
  const chainId = edit.chainId ?? crypto.randomUUID();
  if (edit.kind === 'save' && edit.chainId && !resolveCharacterArmChains(character).some(item => item.id === edit.chainId)) {
    throw new Error('The selected chain no longer exists. Omit chainId only when creating a new chain.');
  }
  const updated = edit.kind === 'save'
    ? saveCharacterArmChain(project, address, edit.chain, chainId, { name: edit.title, kind: edit.role })
    : edit.kind === 'rename' ? renameCharacterArmChain(project, address, chainId, edit.title)
    : deleteCharacterArmChain(project, address, chainId);
  return { project: updated, value: { ...address, chainId, characterId: character.id, editKind: edit.kind, sharedDefinition: true } };
}
