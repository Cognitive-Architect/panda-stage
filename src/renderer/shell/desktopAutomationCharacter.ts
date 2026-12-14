import { CharacterBoneService, CharacterService, resolveCharacterPartVisualSource, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const characters = new CharacterService();
const bones = new CharacterBoneService();

type CharacterEdit = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'character.create' | 'character.composite.create' | 'character.parts.create' | 'character.bone.create' | 'character.bone.edit';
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
  if (command.name === 'character.composite.create') {
    const { title: name, bodyAssetId, bodyPlacement, facePlacement, expressions, defaultExpressionIndex, mouthOpenAssetId } = command;
    if (defaultExpressionIndex !== undefined && defaultExpressionIndex >= expressions.length) throw new Error('The default expression is not in the supplied list.');
    const assets = [bodyAssetId, ...expressions.map(expression => expression.assetId), ...(mouthOpenAssetId ? [mouthOpenAssetId] : [])];
    for (const id of new Set(assets)) assertAssetAvailable(id);
    const next = characters.createComposite(project, { name, bodyAssetId, bodyPlacement, facePlacement, expressions,
      defaultExpressionIndex, mouthOpenAssetId });
    const character = next.characters.at(-1);
    if (character?.mode !== 'composite') throw new Error('The composite Character was not created.');
    return { project: next, label: '新建身体＋脸角色', value: { characterId: character.id, expressionId: character.defaultExpressionId,
      expressionIds: character.expressions.map(({ id }) => id) } };
  }
  if (command.name === 'character.parts.create') {
    for (const part of command.parts) {
      const source = resolveCharacterPartVisualSource(part);
      if (source.kind === 'image') assertAssetAvailable(source.assetId);
    }
    const next = characters.createAdaptiveParts(project, {
      name: command.title, parts: command.parts, sourceRootTransform: command.sourceRootTransform,
    });
    const character = next.characters.at(-1);
    if (character?.mode !== 'adaptive-parts') throw new Error('The adaptive Parts Character was not created.');
    return { project: next, label: '新建分件角色', value: { characterId: character.id, partIds: character.parts.map(({ partId }) => partId) } };
  }
  if (command.name === 'character.bone.edit') return editBone(project, command);
  const next = bones.createBone(project, command.characterId, command.bone);
  const character = next.characters.find(({ id }) => id === command.characterId);
  const bone = character?.mode === 'adaptive-parts' ? character.bones?.at(-1) : undefined;
  if (!bone) throw new Error('The resulting character has no new Bone.');
  return { project: next, label: '新建骨骼', value: { characterId: command.characterId, boneId: bone.id } };
}


function editBone(project: Project, { characterId, boneId, edit }: Extract<CharacterEdit, { name: 'character.bone.edit' }>) {
  let next: Project;
  let label: string;
  switch (edit.kind) {
    case 'update':
      next = bones.updateBone(project, characterId, boneId, edit.changes);
      label = '更新骨骼';
      break;
    case 'reparent':
      next = bones.reparentBone(project, characterId, boneId, edit.parentBoneId);
      label = '更换骨骼父级';
      break;
    case 'bind-part':
      next = bones.bindBonePart(project, characterId, boneId, edit.partId);
      label = '绑定骨骼部件';
      break;
    case 'delete':
      next = bones.deleteBone(project, characterId, boneId);
      label = '删除骨骼子树';
      break;
  }
  const character = next.characters.find(({ id }) => id === characterId);
  const remaining = character?.mode === 'adaptive-parts' ? character.bones ?? [] : [];
  if (edit.kind === 'delete') {
    const original = project.characters.find(({ id }) => id === characterId);
    const originalBones = original?.mode === 'adaptive-parts' ? original.bones ?? [] : [];
    const keptIds = new Set(remaining.map(({ id }) => id));
    return { project: next, label, value: {
      characterId, boneId, removedBoneIds: originalBones.filter(({ id }) => !keptIds.has(id)).map(({ id }) => id),
    } };
  }
  const bone = remaining.find(({ id }) => id === boneId);
  if (!bone) throw new Error('The edited Bone is missing from the resulting character.');
  return { project: next, label, value: { characterId, boneId, bone } };
}
