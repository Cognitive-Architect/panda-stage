import type { Project } from '../../domain';
import { listUsableCharacterCandidates } from '../../domain/scene/sceneResolver';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { applyDesktopProjectAuthoringCommand } from './desktop-project-authoring';
import { applyDesktopCharacterEdit } from './desktopAutomationCharacter';
import { applyDesktopStagingEdit } from './desktopAutomationStaging';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'casting.apply' }>;

/** Compose the editor's real domain operations in one existing History transaction.
 * External files must already have passed the formal import transaction. */
export function applyDesktopCasting(project: Project, command: Command, assertAssetAvailable: (id: string) => void) {
  const { session, expectedRevision, shotId, candidate, placement } = command;
  const shot = project.shots.find(item => item.id === shotId);
  if (!shot) throw new Error('选中的镜头不存在。');
  if (placement.kind === 'replace-placeholder') {
    const layer = shot.layers.find(item => item.id === placement.layerId);
    if (!layer || layer.locked || layer.source.kind !== 'character') {
      throw new Error('请明确选中一个未锁定的占位角色图层。');
    }
    const currentId = layer.source.characterId;
    const actor = project.characters.find(item => item.id === currentId);
    if (actor?.appearanceStatus !== 'placeholder') throw new Error('选中的图层不是占位角色；不会覆盖已定稿角色。');
  }

  // No filenames, ranks, selected GUI rows or inferred aliases are used here.
  const ready = candidate.kind === 'imported-image'
    ? applyDesktopCharacterEdit(project, {
      name: 'character.create', title: candidate.title, assetId: candidate.assetId, expressionName: candidate.expressionName,
    }, assertAssetAvailable).project
    : project;
  const character = candidate.kind === 'imported-image'
    ? ready.characters.at(-1)
    : ready.characters.find(item => item.id === candidate.characterId);
  if (!character) throw new Error('明确选中的角色不存在。');
  if (placement.kind === 'replace-placeholder' && character.appearanceStatus === 'placeholder') {
    throw new Error('请选择正式角色替换占位角色。');
  }

  if (placement.kind === 'replace-placeholder') {
    const usable = listUsableCharacterCandidates(ready).find(item => item.characterId === character.id)?.usable;
    if (!usable) throw new Error('选中的角色缺少可用的默认外观。');
    const changed = applyDesktopProjectAuthoringCommand(ready, { name: 'c02.skin', session, expectedRevision,
      operation: { kind: 'replace-character', shotId, layerId: placement.layerId, targetCharacterId: character.id,
        migrateDialogues: placement.migrateDialogues },
    }, assertAssetAvailable);
    return { project: changed.project, label: '选角并替换占位', value: {
      ...changed.value, characterId: character.id, shotId, layerId: placement.layerId,
      assembled: candidate.kind === 'imported-image',
    } };
  }

  const placed = applyDesktopStagingEdit(ready, { name: 'layer.place', session, expectedRevision, shotId,
    source: { kind: 'character', characterId: character.id, expressionId: placement.expressionId },
    position: placement.position,
  }, assertAssetAvailable);
  return { project: placed.project, label: '选角并放入镜头', value: {
    ...placed.value, characterId: character.id, assembled: candidate.kind === 'imported-image',
  } };
}
