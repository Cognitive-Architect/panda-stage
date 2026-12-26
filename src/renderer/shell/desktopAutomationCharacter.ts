import type { FaceImageBounds } from '../features/characters/faceBindingImageBounds';
import { planAssemblyHandRepair } from '../../domain/services/AssemblyHandRepairService';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { CharacterBoneService, CharacterService, resolveCharacterPartVisualSource, type Project } from '../../domain';
import type { CharacterPartVisualSource } from '../../domain';
import { lastValidFrameTime, resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import { CharacterPartAttachmentEventService } from '../../domain/services/CharacterPartAttachmentEventService';
import { CharacterPartInstanceService } from '../../domain/services/CharacterPartInstanceService';
import { characterPartPlacementForReplacement, characterPartSourceBounds, characterPartTransformFromStaticAdjustment, removeAdaptivePartFromDefinition } from '../../domain';
import { CharacterVectorSkinService } from '../../domain/services/CharacterVectorSkinService';
import { SubtitleStyleService } from '../../domain/services/SubtitleStyleService';
import { resolveCharacterFaceSource } from '../../domain/selectors/characterFaceSource';
import type { CharacterFaceSource } from '../../domain/models/character';
import type { ProductionEdit } from '../../shared/desktop-automation-api';

const characters = new CharacterService();
const bones = new CharacterBoneService();
const partInstances = new CharacterPartInstanceService();
const partAttachments = new CharacterPartAttachmentEventService();
const skins = new CharacterVectorSkinService();

type CharacterEdit = Extract<ProductionEdit, {
  name: 'character.create' | 'character.composite.create' | 'character.parts.create' | 'character.definition.edit' | 'character.part.instance.edit' | 'character.bone.create' | 'character.bone.edit';
}>;

export function applyDesktopCharacterEdit(project: Project, command: CharacterEdit, assertAssetAvailable: (id: string) => void, allowAssemblyRepair = false,
  faceBounds?: FaceImageBounds): {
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
  if (command.name === 'character.definition.edit') return editDefinition(project, command, assertAssetAvailable, faceBounds);
  if (command.name === 'character.part.instance.edit') return editPartInstance(project, command, assertAssetAvailable, allowAssemblyRepair);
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
  visibleBoundsByAssetId?: FaceImageBounds,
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
    case 'expression.flip': next = characters.setExpressionFlipX(project, characterId, edit.expressionId, edit.flipX); break;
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
    case 'body.placement': next = characters.applyCompositeUpdate(project, characterId, { bodyPlacement: edit.placement }); break;
    case 'head.set':
      if (edit.head) assertAssetAvailable(edit.head.assetId);
      next = characters.applyCompositeUpdate(project, characterId, { head: edit.head });
      break;
    case 'head.intensity': next = characters.setTalkingHeadMotionIntensityPercent(project, characterId, edit.percent); break;
    case 'default.transform': next = characters.setDefaultTransform(project, characterId, edit.scale, edit.flipX); break;
    case 'body.source':
      assertAssetAvailable(edit.assetId);
      next = characters.replaceBodyAsset(project, characterId, edit.assetId);
      break;
    case 'action.save':
      next = characters.setAction(project, characterId, { ...edit, id: edit.actionId });
      break;
    case 'action.remove': next = characters.removeAction(project, characterId, edit.actionId); break;
    case 'subtitle.preference': next = new SubtitleStyleService().setCharacterPreference(project, characterId, edit.patch); break;
    case 'talking':
      next = edit.expressionId
        ? characters.setExpressionTalkingAnimation(project, characterId, edit.expressionId, edit.animationId, edit.playback)
        : characters.setTalkingAnimation(project, characterId, edit.animationId, edit.playback);
      break;
    case 'skin.create': next = skins.create(project, characterId, edit); break;
    case 'skin.delete': next = skins.delete(project, characterId, edit.skinId); break;
    case 'face.binding':
      next = characters.setAdaptivePartsFaceBinding(project, characterId,
        edit.binding && { ...edit.binding, visibleBoundsByAssetId });
      break;
    case 'head.binding': {
      if (current.mode !== 'adaptive-parts' || edit.partIds?.some(id => !current.parts.some(part => part.partId === id))) {
        throw new Error('Choose existing head parts.');
      }
      next = characters.setAdaptivePartsHeadMotionBinding(project, characterId, edit.partIds);
      break;
    }
    case 'part.add': {
      const definition = characters.getAdaptivePartsDefinition(project, characterId);
      const source = resolveCharacterPartVisualSource(edit.part);
      if (source.kind === 'image') assertAssetAvailable(source.assetId);
      else guardFace({ kind: 'fla-graphic', animationId: source.animationId, firstFrame: 0 });
      next = characters.applyAdaptivePartsDefinition(project, characterId, { ...definition, parts: [...definition.parts, edit.part] });
      break;
    }
    case 'part.source': {
      const definition = characters.getAdaptivePartsDefinition(project, characterId);
      const part = definition.parts.find(item => item.partId === edit.partId);
      if (!part) throw new Error('Part not found.');
      const oldBounds = characterPartSourceBounds(part, project.animations, project.assets);
      const updated = { ...part };
      const source = edit.source;
      if (source.kind === 'image') {
        assertAssetAvailable(source.assetId);
        const asset = project.assets.find(item => item.id === source.assetId);
        if (asset?.kind !== 'image') throw new Error('Expected an image asset.');
        const { width, height } = asset;
        updated.assetId = asset.id;
        updated.imageMapping = { sourceWidth: width, sourceHeight: height, crop: { x: 0, y: 0, width, height }, exportScale: 1 };
        delete updated.visualSource;
      } else {
        guardFace({ ...source, firstFrame: 0 });
        updated.visualSource = source;
        delete updated.assetId;
        delete updated.imageMapping;
      }
      const newBounds = characterPartSourceBounds(updated, project.animations, project.assets);
      if (!oldBounds || !newBounds) throw new Error('Part bounds unavailable.');
      const placement = characterPartPlacementForReplacement({
        sourceRootTransform: definition.sourceRootTransform, oldRestTransform: part.restTransform, oldBounds, newBounds,
      });
      next = characters.applyAdaptivePartsDefinition(project, characterId, { ...definition,
        parts: definition.parts.map(item => item === part ? { ...updated, ...placement } : item) });
      break;
    }
    case 'part.remove': {
      const definition = characters.getAdaptivePartsDefinition(project, characterId);
      if (!definition.parts.some(part => part.partId === edit.partId)) throw new Error('Part not found.');
      next = characters.applyAdaptivePartsDefinition(project, characterId, removeAdaptivePartFromDefinition(definition, edit.partId));
      break;
    }
    case 'part.adjust': {
      const definition = characters.getAdaptivePartsDefinition(project, characterId);
      const part = definition.parts.find(item => item.partId === edit.partId);
      if (!part) throw new Error('Part not found.');
      const bounds = characterPartSourceBounds(part, project.animations, project.assets);
      if (!bounds) throw new Error('Part bounds unavailable.');
      const sourceRestTransform = part.sourceRestTransform ?? part.restTransform;
      const restTransform = characterPartTransformFromStaticAdjustment(definition.sourceRootTransform, sourceRestTransform, bounds, edit.adjustment);
      next = characters.updateAdaptivePart(project, characterId, edit.partId, {
        sourceRestTransform, restTransform, staticAdjustment: edit.adjustment,
      });
      break;
    }
    case 'part.edit': next = characters.updateAdaptivePart(project, characterId, edit.partId, edit.changes); break;
  }
  const character = next.characters.find(candidate => candidate.id === characterId);
  return { project: next, label: '编辑角色定义', value: { scope: 'definition', characterId, edit: edit.kind,
    ...(edit.kind === 'skin.create' ? { skinId: skins.list(next, characterId).at(-1)?.id } : {}),
    ...(edit.kind === 'action.save' ? { actionId: edit.actionId ?? character?.actions?.at(-1)?.id } : {}),
    ...(edit.kind === 'part.add' ? { partId: edit.part.partId } : {}),
    ...(edit.kind === 'expression.add' ? { expressionId: character?.expressions?.at(-1)?.id } : {}),
    ...(edit.kind === 'delete' ? { deleted: !character } : {}),
  } };
}

function editPartInstance(
  project: Project,
  { shotId, layerId, partId, edit }: Extract<CharacterEdit, { name: 'character.part.instance.edit' }>,
  assertAssetAvailable: (id: string) => void,
  allowAssemblyRepair: boolean,
) {
  const target = { shotId, layerId, partId };
  const assertVisualSourceAvailable = (source: CharacterPartVisualSource) => {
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
  };
  let next: Project;
  switch (edit.kind) {
    case 'replace': {
      assertVisualSourceAvailable(edit.source);
      next = partInstances.replace(project, { ...target, source: edit.source,
        ...(edit.sizeMode !== undefined ? { sizeMode: edit.sizeMode } : {}),
        ...(edit.allowRigidFallback !== undefined ? { allowRigidFallback: edit.allowRigidFallback } : {}),
        ...(edit.anchors !== undefined ? { anchors: edit.anchors } : {}),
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
    case 'attachment-key': {
      if (edit.mode === 'source') {
        assertVisualSourceAvailable(edit.source);
        if (edit.assemblyRepair) {
          if (!allowAssemblyRepair) throw Error('场记回填必须通过正式独立试演采纳。');
          const checked = planAssemblyHandRepair(project, edit.assemblyRepair);
          if (checked.target.shotId !== shotId || checked.target.layerId !== layerId ||
              checked.target.partId !== partId || checked.target.timeMs !== edit.timeMs ||
              stableReceiptJson(checked.source) !== stableReceiptJson(edit.source))
            throw Error('原场记与实际换件目标不一致，请重新核对。');
          next = checked.project;
          break;
        }
        next = partAttachments.setSource(project, {
          ...target, timeMs: edit.timeMs, source: edit.source,
          ...(edit.sizeMode !== undefined ? { sizeMode: edit.sizeMode } : {}),
          ...(edit.allowRigidFallback !== undefined ? { allowRigidFallback: edit.allowRigidFallback } : {}),
          ...(edit.anchors !== undefined ? { anchors: edit.anchors } : {}),
        });
      } else if (edit.mode === 'inherit') {
        next = partAttachments.setInherit(project, { ...target, timeMs: edit.timeMs });
      } else {
        const shot = project.shots.find(item => item.id === shotId);
        if (!shot || edit.timeMs >= shot.durationMs) throw new Error('请把播放头移到镜头内的有效帧。');
        const snapped = Math.min(resolveTimelineFrameTime(edit.timeMs, shot.durationMs), lastValidFrameTime(shot.durationMs - 1));
        const event = shot.timelineEvents.find(
          row => row.type === 'character-part-attachment' && row.layerId === layerId && row.partId === partId && row.startMs === snapped,
        );
        if (!event) throw new Error('这个换件键已不存在。');
        next = partAttachments.delete(project, { shotId, layerId, eventId: event.id });
      }
      break;
    }
  }
  const nextShot = next.shots.find(shot => shot.id === shotId);
  const layer = nextShot?.layers.find(candidate => candidate.id === layerId);
  const attachmentEvent = edit.kind === 'attachment-key' && nextShot && edit.timeMs < nextShot.durationMs
    ? nextShot.timelineEvents.find(row =>
        row.type === 'character-part-attachment' && row.layerId === layerId && row.partId === partId &&
        row.startMs === Math.min(resolveTimelineFrameTime(edit.timeMs, nextShot.durationMs), lastValidFrameTime(nextShot.durationMs - 1))) ?? null
    : undefined;
  return { project: next, label: '编辑镜头角色部件', value: {
    scope: 'instance', ...target, edit: edit.kind, override: layer?.characterPartOverrides?.[partId] ?? null,
    ...(attachmentEvent !== undefined ? { attachmentEvent } : {}),
  } };
}
