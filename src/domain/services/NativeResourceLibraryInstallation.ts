import type { NativeResourceLibraryKind, ResourceLibraryMode } from '../models/importProvenance';
import type { Project } from '../models/project';

export interface NativeLibraryDefinition { id: string; name: string }
export function nativeLibraryDefinitions(project: Project, kind: NativeResourceLibraryKind, actorId?: string): readonly NativeLibraryDefinition[] {
  switch (kind) {
    case 'image':
    case 'audio': return project.assets.filter(asset => asset.kind === kind);
    case 'animation': return project.animations;
    case 'animation-segment': return project.animationSegments ?? [];
    case 'shot-template': return project.shotTemplates ?? [];
    case 'composition': return project.compositions ?? [];
    case 'whole-shot': return project.shots;
    case 'shared-scene': return project.sharedScenes ?? [];
    case 'motion-preset': return project.userMotionPresets ?? [];
    case 'action-recipe': return project.actionRecipes ?? [];
    case 'universal-motion': return project.universalMotions ?? [];
    case 'character-action': return project.characters.filter(actor => !actorId || actor.id === actorId).flatMap(actor => actor.actions ?? []);
    case 'character-pose': return project.characters.filter(actor => !actorId || actor.id === actorId)
      .flatMap(actor => actor.mode === 'adaptive-parts' ? actor.bodyPoses ?? [] : []);
    case 'character-skin': return project.characters.filter(actor => !actorId || actor.id === actorId)
      .flatMap(actor => actor.mode !== 'composite' ? actor.skins ?? [] : []);
  }
}

export function editNativeLibraryMode(project: Project, installationId: string, expectedVersionId: string, mode: ResourceLibraryMode) {
  const row = project.libraryInstallations?.find(item => item.id === installationId);
  if (!row || row.versionId !== expectedVersionId) throw new Error('安装的资源版本已变化；请重新查看。');
  if (row.mode === mode) return project;
  if (row.mode === 'independent') throw new Error('此独立版本保留来源记录，但不会重新关联；请重新导入。');
  return { ...project, libraryInstallations: project.libraryInstallations!.map(item => item.id === row.id ? { ...item, mode } : item) };
}
