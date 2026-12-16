import { createHash, randomUUID } from 'node:crypto';
import { isFlaGraphicDefinition } from '../../domain/models/animation';
import { materializeSharedSceneIntoShot } from '../../domain/services/SharedSceneService';
import { ProjectSchema, type Project } from '../../domain/models/project';
import type { NativeResourceLibraryKind, NativeResourceLibraryInstallation, ResourceLibraryMode } from '../../domain/models/importProvenance';
import { nativeLibraryDefinitions, type NativeLibraryDefinition } from '../../domain/services/NativeResourceLibraryInstallation';
import { collectProjectResourceClosure, type BuiltProjectResourceImportCandidate } from '../../domain/services/ProjectResourceImportPlanner';
import type { ProjectResourceImportSelection } from '../../shared/project-resource-import-api';

export function libraryDefinitionDigest(project: Project, kind: NativeResourceLibraryKind, definition: NativeLibraryDefinition) {
  const closure = collectProjectResourceClosure(project, [{ kind, id: definition.id }]);
  const media = closure.assets.map(asset => [asset.id, asset.sha256, asset.relativePath]);
  const takes = kind === 'whole-shot' ? project.shotTakes?.find(set => set.shotId === definition.id) : undefined;
  const signature = [definition, media, takes, closure.issues];
  return createHash('sha256').update(JSON.stringify(signature)).digest('hex');
}

function transferTarget(before: Project, candidate: BuiltProjectResourceImportCandidate,
  kind: NativeResourceLibraryKind, selection: ProjectResourceImportSelection) {
  const actorId = selection.actionTarget?.characterId;
  const prior = new Set(nativeLibraryDefinitions(before, kind, actorId).map(row => row.id));
  const definitions = nativeLibraryDefinitions(candidate.project, kind, actorId);
  const exactId = kind === 'image' || kind === 'audio' ? candidate.assetIdMap.get(selection.id)
    : kind === 'animation' ? candidate.animationIdMap.get(selection.id) : undefined;
  const added = definitions.filter(row => !prior.has(row.id));
  const target = exactId ? definitions.find(row => row.id === exactId) : added.length === 1 ? added[0] : undefined;
  if (!target) throw new Error('不能确认此资源在目标工程中的唯一位置；未保存本次导入。');
  return target;
}


export function installNativeLibraryDefinition(before: Project, candidate: BuiltProjectResourceImportCandidate,
  kind: NativeResourceLibraryKind, selection: ProjectResourceImportSelection,
  publication: { entryId: string; versionId: string; mode?: ResourceLibraryMode }, source: Project) {
  const actorId = selection.actionTarget?.characterId;
  const target = transferTarget(before, candidate, kind, selection);
  const rows = before.libraryInstallations ?? [];
  const previous = rows.find(row => row.kind === kind && row.targetId === target.id && row.actorId === actorId);
  if (previous) return candidate.project;
  const sourceMemberIds = kind === 'shared-scene'
    ? source.sharedScenes?.find(scene => scene.id === selection.id)?.members.map(member => member.memberId)
    : undefined;
  const installed: NativeResourceLibraryInstallation = {
    id: randomUUID(), kind, sourceId: selection.id, targetId: target.id, entryId: publication.entryId,
    versionId: publication.versionId, mode: publication.mode ?? 'independent', installedSignature: libraryDefinitionDigest(candidate.project, kind, target),
    ...(actorId ? { actorId } : {}),
    ...(sourceMemberIds ? { sourceMemberIds } : {}),
    ...(selection.actionTarget ? { actorBinding: selection.actionTarget } : {}),
  };
  return ProjectSchema.parse({ ...candidate.project, libraryInstallations: [...rows, installed] });
}


export function nativeLibraryUpgradeReason(project: Project, binding: NativeResourceLibraryInstallation) {
  if (binding.mode !== 'follow') return '只有跟随来源的资源可以更新。';
  const local = nativeLibraryDefinitions(project, binding.kind, binding.actorId).find(row => row.id === binding.targetId);
  if (!local) return '本地定义已移除，保留原有版本记录。';
  if (libraryDefinitionDigest(project, binding.kind, local) !== binding.installedSignature) return '本地有修改。保留现有内容；可按独立副本导入新版本。';
  if (binding.kind === 'whole-shot') return '为保护已编排演法和镜头身份，完整镜头的新版须作为新镜头导入。';
}

export function upgradeNativeLibraryDefinition(before: Project, candidate: BuiltProjectResourceImportCandidate,
  selection: ProjectResourceImportSelection, publication: { entryId: string; versionId: string }, installationId: string, sourceProject: Project) {
  const binding = before.libraryInstallations?.find(row => row.id === installationId);
  if (!binding || selection.kind !== binding.kind || selection.id !== binding.sourceId || publication.entryId !== binding.entryId ||
      JSON.stringify(selection.actionTarget) !== JSON.stringify(binding.actorBinding))
    throw new Error('资源的原始身份或对应关系已变化，未覆盖现有内容。');
  const blocked = nativeLibraryUpgradeReason(before, binding);
  if (blocked) throw new Error(blocked);
  const { kind, targetId } = binding;
  const staged = candidate.project;
  const next = transferTarget(before, candidate, kind, selection);
  const local = nativeLibraryDefinitions(before, kind, binding.actorId).find(row => row.id === targetId)!;
  const alreadyPresent = nativeLibraryDefinitions(before, kind, binding.actorId).some(row => row.id === next.id);
  const replace = <T extends NativeLibraryDefinition>(rows: readonly T[] | undefined) => {
    const from = rows?.find(row => row.id === next.id);
    if (!from || !rows) throw new Error('无法定位准备好的资源，未覆盖现有内容。');
    return rows.flatMap(row => row.id === targetId ? [{ ...from, id: targetId, name: local.name }]
      : row.id === next.id && !alreadyPresent ? [] : [row]);
  };
  let project: Project = staged;
  let sourceMemberIds = binding.sourceMemberIds;
  if (kind === 'image' || kind === 'audio') {
    const installed = before.assets.find(row => row.id === targetId)!;
    const nextAsset = staged.assets.find(row => row.id === next.id)!;
    if (installed.kind !== kind || nextAsset.kind !== kind || installed.mimeType !== nextAsset.mimeType ||
        (installed.kind === 'image' && nextAsset.kind === 'image' &&
          (installed.width !== nextAsset.width || installed.height !== nextAsset.height || installed.usage !== nextAsset.usage)) ||
        (installed.kind === 'audio' && nextAsset.kind === 'audio' && installed.durationMs !== nextAsset.durationMs))
      throw new Error('新版的媒体格式、画面尺寸或声音时长已改变；保留镜头中已安装的版本。');
    project = { ...staged, assets: replace(staged.assets) };
    candidate.importedAssets = candidate.importedAssets.map(row => row.id === next.id ? { ...row, id: targetId, name: local.name } : row);
  } else if (kind === 'animation') {
    const installed = before.animations.find(row => row.id === targetId)!;
    const incoming = staged.animations.find(row => row.id === next.id)!;
    if (isFlaGraphicDefinition(installed) !== isFlaGraphicDefinition(incoming) || installed.durationMs !== incoming.durationMs)
      throw new Error('新版改变了原生动画类型或时长；请作为独立定义导入。');
    project = { ...staged, animations: replace(staged.animations) };
    candidate.importedAnimations = candidate.importedAnimations.map(row => row.id === next.id ? { ...row, id: targetId, name: local.name } : row);
  } else if (kind === 'shared-scene') {
    const oldScene = before.sharedScenes?.find(scene => scene.id === targetId);
    const prepared = staged.sharedScenes?.find(scene => scene.id === next.id);
    const source = sourceProject.sharedScenes?.find(scene => scene.id === selection.id);
    if (!oldScene || !prepared || !source || !sourceMemberIds ||
      source.members.length !== sourceMemberIds.length || oldScene.members.length !== sourceMemberIds.length ||
      prepared.members.length !== source.members.length) throw new Error('新版改变了布景成员集合；保留既有实例，可独立导入。');
    const targetBySource = new Map(sourceMemberIds.map((id, i) => [id, oldScene.members[i]!]));
    const realIds = new Map(prepared.members.map((member, i) => {
      const local = targetBySource.get(source.members[i]!.memberId);
      if (!local || local.role !== member.role) throw new Error('新版布景成员身份或角色不兼容；保留既有实例。');
      return [member.memberId, local.memberId];
    }));
    const scene = { ...prepared, id: targetId, name: local.name,
      members: prepared.members.map(member => ({ ...member, memberId: realIds.get(member.memberId)!,
        ...(member.parentMemberId ? { parentMemberId: realIds.get(member.parentMemberId)! } : {}),
      })),
    };
    project = { ...staged, sharedScenes: staged.sharedScenes!.flatMap(row => row.id === targetId ? [scene] : row.id === next.id ? [] : [row]),
      shots: staged.shots.map(shot => materializeSharedSceneIntoShot(shot, scene)) };
    sourceMemberIds = source.members.map(member => member.memberId);
  }
  else if (kind === 'shot-template') project = { ...staged, shotTemplates: replace(staged.shotTemplates) };
  else if (kind === 'motion-preset') project = { ...staged, userMotionPresets: replace(staged.userMotionPresets) };
  else if (kind === 'animation-segment') project = { ...staged, animationSegments: replace(staged.animationSegments) };
  else if (kind === 'action-recipe') project = { ...staged, actionRecipes: replace(staged.actionRecipes) };
  else if (kind === 'universal-motion') project = { ...staged, universalMotions: replace(staged.universalMotions) };
  else if (kind === 'character-action' || kind === 'character-pose' || kind === 'character-skin') {
    project = { ...staged, characters: staged.characters.map(actor => {
      if (actor.id !== binding.actorId) return actor;
      if (kind === 'character-action') return { ...actor, actions: replace(actor.actions) };
      if (kind === 'character-pose' && actor.mode === 'adaptive-parts') return { ...actor, bodyPoses: replace(actor.bodyPoses) };
      if (kind === 'character-skin' && actor.mode !== 'composite') return { ...actor, skins: replace(actor.skins) };
      return actor;
    }) };
  }
  if (kind === 'character-action' && candidate.importedActions) candidate.importedActions = candidate.importedActions.map(row =>
    row.actionId === next.id ? { ...row, actionId: targetId } : row);
  if (kind === 'shot-template') {
    candidate.shotTemplateResults = candidate.shotTemplateResults.map(row => row.targetId === next.id ? { ...row, targetId } : row);
    candidate.importedShotTemplateIds = candidate.importedShotTemplateIds?.map(id => id === next.id ? targetId : id);
  }
  if (kind === 'motion-preset') candidate.importedMotionPresetIds = candidate.importedMotionPresetIds?.map(id => id === next.id ? targetId : id);
  if (kind === 'animation-segment') candidate.importedAnimationSegmentIds = candidate.importedAnimationSegmentIds?.map(id => id === next.id ? targetId : id);
  if (kind === 'action-recipe') candidate.importedActionRecipeIds = candidate.importedActionRecipeIds?.map(id => id === next.id ? targetId : id);
  // Validate all existing placements, clips and project references before any bytes are committed.
  const installed = nativeLibraryDefinitions(project, kind, binding.actorId).find(row => row.id === targetId);
  if (!installed) throw new Error('无法保留已安装的原生定义。');
  return ProjectSchema.parse({ ...project, libraryInstallations: before.libraryInstallations!.map(row =>
    row.id === installationId ? { ...row, versionId: publication.versionId, installedSignature: libraryDefinitionDigest(project, kind, installed), ...(sourceMemberIds ? { sourceMemberIds } : {}) } : row),
  });
}
