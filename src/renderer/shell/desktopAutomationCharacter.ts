import { CharacterBoneService, CharacterService, resolveCharacterPartVisualSource, type Project } from '../../domain';
import { CharacterPartInstanceService } from '../../domain/services/CharacterPartInstanceService';
import { resolveCharacterFaceSource } from '../../domain/selectors/characterFaceSource';
import type { CharacterFaceSource } from '../../domain/models/character';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const characters = new CharacterService();
const bones = new CharacterBoneService();
const partInstances = new CharacterPartInstanceService();

type CharacterEdit = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'character.create' | 'character.composite.create' | 'character.parts.create' | 'character.definition.edit' | 'character.part.instance.edit' | 'character.bone.create' | 'character.bone.edit';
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
  if (command.name === 'character.definition.edit') return editDefinition(project, command, assertAssetAvailable);
  if (command.name === 'character.part.instance.edit') return editPartInstance(project, command, assertAssetAvailable);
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

function editDefinition(
  project: Project,
  { characterId, edit }: Extract<CharacterEdit, { name: 'character.definition.edit' }>,
  assertAssetAvailable: (id: string) => void,
) {
  const current = project.characters.find(character => character.id === characterId);
  if (!current) throw new Error('This Character definition is no longer in the Project.');
  const guardFace = (source: CharacterFaceSource) => {
    const face = resolveCharacterFaceSource(project, source);
    const ids = new Set([...(face.flaGraphic?.resourceAssetIds ?? []), ...(face.assetId ? [face.assetId] : [])]);
    for (const id of ids) assertAssetAvailable(id);
  };
  let next: Project;
  switch (edit.kind) {
    case 'rename': next = characters.renameCharacter(project, characterId, edit.name); break;
    case 'delete': next = characters.deleteCharacter(project, characterId); break;
    case 'expression.add':
      guardFace(edit.source);
      next = characters.addExpression(project, characterId, edit.source.kind === 'image'
        ? { name: edit.name, assetId: edit.source.assetId } : { name: edit.name, visualSource: edit.source });
      break;
    case 'expression.rename': next = characters.renameExpression(project, characterId, edit.expressionId, edit.name); break;
    case 'expression.source':
      guardFace(edit.source);
      next = characters.setExpressionVisualSource(project, characterId, edit.expressionId, edit.source);
      break;
    case 'expression.default':
      next = edit.expressionId ? characters.setDefaultExpression(project, characterId, edit.expressionId)
        : characters.clearDefaultExpression(project, characterId);
      break;
    case 'expression.remove': next = characters.removeExpression(project, characterId, edit.expressionId); break;
    case 'mouth.source':
      if (edit.source) guardFace(edit.source);
      next = characters.setMouthOpenVisualSource(project, characterId, edit.source);
      break;
    case 'mouth.poses':
      for (const pose of edit.poseSet.poses) guardFace(pose.source);
      next = characters.setMouthPoseSet(project, characterId, edit.poseSet);
      break;
    case 'face.placement':
      next = current.mode === 'adaptive-parts' ? characters.updateAdaptivePartsFacePlacement(project, characterId, edit.placement)
        : characters.setFacePlacement(project, characterId, edit.placement);
      break;
    case 'body.source':
      assertAssetAvailable(edit.assetId);
      next = characters.replaceBodyAsset(project, characterId, edit.assetId);
      break;
    case 'part.edit': next = characters.updateAdaptivePart(project, characterId, edit.partId, edit.changes); break;
  }
  const character = next.characters.find(candidate => candidate.id === characterId);
  return { project: next, label: '编辑角色定义', value: { scope: 'definition', characterId, edit: edit.kind,
    ...(edit.kind === 'expression.add' ? { expressionId: character?.expressions?.at(-1)?.id } : {}),
    ...(edit.kind === 'delete' ? { deleted: !character } : {}),
  } };
}

function editPartInstance(
  project: Project,
  { shotId, layerId, partId, edit }: Extract<CharacterEdit, { name: 'character.part.instance.edit' }>,
  assertAssetAvailable: (id: string) => void,
) {
  const target = { shotId, layerId, partId };
  let next: Project;
  switch (edit.kind) {
    case 'replace': {
      const source = edit.source;
      if (source.kind === 'image') assertAssetAvailable(source.assetId);
      else {
        const animation = project.animations.find(item => item.id === source.animationId);
        if (animation) {
          const face = resolveCharacterFaceSource(project, { kind: 'fla-graphic', animationId: animation.id,
            firstFrame: animation.frames.findIndex(frame => frame.ordinal === (source.poseFrameOrdinal ?? animation.frames[0]?.ordinal)) });
          for (const id of face.flaGraphic?.resourceAssetIds ?? []) assertAssetAvailable(id);
          if (face.assetId) assertAssetAvailable(face.assetId);
        }
      }
      next = partInstances.replace(project, { ...target, source: edit.source,
        ...(edit.sizeMode !== undefined ? { sizeMode: edit.sizeMode } : {}),
        ...(edit.allowRigidFallback !== undefined ? { allowRigidFallback: edit.allowRigidFallback } : {}),
      });
      break;
    }
    case 'restore': next = partInstances.restore(project, target); break;
    case 'adjustment': next = partInstances.setAdjustment(project, target, edit.value); break;
    case 'appearance':
      next = partInstances.setAppearance(project, target, {
        ...(edit.opacity !== undefined ? { opacity: edit.opacity } : {}),
        ...(edit.visible !== undefined ? { visible: edit.visible } : {}),
      });
      break;
  }
  const layer = next.shots.find(shot => shot.id === shotId)?.layers.find(candidate => candidate.id === layerId);
  return { project: next, label: '编辑镜头角色部件', value: {
    scope: 'instance', ...target, edit: edit.kind, override: layer?.characterPartOverrides?.[partId] ?? null,
  } };
}
