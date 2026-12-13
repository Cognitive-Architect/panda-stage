import { CharacterBoneService, CharacterService, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const characters = new CharacterService();
const bones = new CharacterBoneService();

type CharacterEdit = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'character.create' | 'character.bone.create';
}>;

export function applyDesktopCharacterEdit(project: Project, command: CharacterEdit, assertAssetAvailable: (id: string) => void): {
  project: Project; label: string; value: Record<string, unknown>;
} {
  if (command.name === 'character.create') {
    assertAssetAvailable(command.assetId);
    const next = characters.create(project, {
      name: command.title,
      expressions: [{ name: command.expressionName ?? '默认', assetId: command.assetId }],
    });
    const character = next.characters.at(-1);
    if (character?.mode !== 'single-image' || !character.defaultExpressionId) {
      throw new Error('The resulting character is missing its default expression.');
    }
    return { project: next, label: '新建整图角色', value: { characterId: character.id, expressionId: character.defaultExpressionId } };
  }
  const next = bones.createBone(project, command.characterId, command.bone);
  const character = next.characters.find(({ id }) => id === command.characterId);
  const bone = character?.mode === 'adaptive-parts' ? character.bones?.at(-1) : undefined;
  if (!bone) throw new Error('The resulting character has no new Bone.');
  return { project: next, label: '新建骨骼', value: { characterId: command.characterId, boneId: bone.id } };
}
