import { imageSourceIdentity } from '../models/partSourceEvidence';
import { findActorResource } from './ProjectActorResourceTransfer';
import { ProjectSchema, type Project } from '../models/project';
import type { ResourceLibraryResourceKind } from '../../shared/resource-library-api';
import { buildProjectResourceImportCatalog, collectProjectResourceClosure } from './ProjectResourceImportPlanner';

/** A version is a portable Project that the existing importer can consume offline. */
export function packResourceLibraryCharacter(project: Project, characterId: string, versionId: string, timestamp: string): Project {
  const closure = collectProjectResourceClosure(project, [{ kind: 'character', id: characterId }]);
  const source = closure.characters.find(item => item.id === characterId);
  if (!source || closure.issues.length) throw new Error(closure.issues[0] ?? '待发布角色不存在。');
  // Per-placement SOURCE edits and cross-actor mappings are authored in the
  // source project, not part of a portable library Character definition.
  const actions = source.actions?.filter(action => !('instanceScope' in action) || !action.instanceScope);
  const character = source.mode === 'adaptive-parts'
    ? { ...source, actions, structureMappings: undefined, motionMappings: undefined, importProvenance: undefined }
    : { ...source, actions, importProvenance: undefined };
  const motions = project.universalMotions?.filter(item => closure.universalMotionIds?.includes(item.id));
  return ProjectSchema.parse({
    schemaVersion: project.schemaVersion, id: versionId, name: character.name,
    width: project.width, height: project.height, fps: project.fps,
    assets: closure.assets.map(asset => asset.kind === 'image' && asset.sha256
      ? { ...asset, importedImageOrigin: imageSourceIdentity(project.id, asset) } : asset), animations: closure.animations, characters: [character],
    voiceProfiles: closure.voiceProfiles, subtitleStyles: [project.subtitleStyles[0]!], shots: [],
    ...(motions?.length ? { universalMotions: motions } : {}),
    createdAt: timestamp, updatedAt: timestamp,
  });
}


/** Existing editable cross-project closure, stored as a portable Project rather than flattened media. */
export function packLibraryResource(project: Project, resource: { kind: ResourceLibraryResourceKind; id: string },
  versionId: string, timestamp: string): Project {
  if (resource.kind === 'character') return packResourceLibraryCharacter(project, resource.id, versionId, timestamp);
  if (resource.kind === 'character-action') {
    const actors = project.characters.flatMap(actor => (actor.actions ?? []).filter(action =>
      action.id === resource.id && !('instanceScope' in action && action.instanceScope)).map(action => ({ actor, action })));
    if (actors.length !== 1) throw new Error('找不到唯一的共享动作；不能发布镜头私有动作。');
    const { actor, action } = actors[0]!;
    // Keep the native rig needed to identify action tracks. Do not include other authored actions, poses, or wardrobes.
    const portable = actor.mode === 'adaptive-parts'
      ? { ...actor, actions: [action], bodyPoses: undefined, skins: undefined, defaultSkinId: undefined }
      : actor.mode === 'single-image' ? { ...actor, actions: [action], skins: undefined, defaultSkinId: undefined } : { ...actor, actions: [action] };
    const staging = { ...project, characters: [portable] } as Project;
    const snapshot = packResourceLibraryCharacter(staging, actor.id, versionId, timestamp);
    return ProjectSchema.parse({ ...snapshot, name: action.name });
  }
  if (resource.kind === 'character-pose' || resource.kind === 'character-skin') {
    const source = findActorResource(project, resource.kind, resource.id);
    if (!source) throw new Error('找不到唯一的来源姿态或皮肤。');
    const { actor, definition } = source;
    const portable = source.kind === 'character-pose'
      ? { ...actor, actions: undefined, bodyPoses: [source.definition], skins: undefined, defaultSkinId: undefined }
      : { ...actor, actions: undefined, bodyPoses: undefined, skins: [source.definition], defaultSkinId: undefined };
    const snapshot = packResourceLibraryCharacter({ ...project, characters: [portable] } as Project, actor.id, versionId, timestamp);
    return ProjectSchema.parse({ ...snapshot, name: definition.name });
  }
  const item = buildProjectResourceImportCatalog(project, project, false, resource.kind === 'whole-shot')
    .find(row => row.kind === resource.kind && row.id === resource.id);
  if (!item || !item.supported) throw new Error(item?.reason ?? '找不到待发布的资源。');
  const closure = collectProjectResourceClosure(project, [resource]);
  if (closure.issues.length) throw new Error(closure.issues[0]);
  const shots = project.shots.filter(shot => closure.wholeShotIds?.includes(shot.id));
  const linkedScenes = new Set(closure.sharedSceneIds);
  const subtitleStyles = [...new Map([project.subtitleStyles[0]!, ...closure.subtitleStyles].map(style => [style.id, style])).values()];
  return ProjectSchema.parse({
    schemaVersion: project.schemaVersion, id: versionId, name: item.name,
    width: project.width, height: project.height, fps: project.fps, shots, subtitleStyles,
    assets: closure.assets.map(asset => asset.kind === 'image' && asset.sha256
      ? { ...asset, importedImageOrigin: imageSourceIdentity(project.id, asset) } : asset), animations: closure.animations, characters: closure.characters, voiceProfiles: closure.voiceProfiles,
    compositions: project.compositions?.filter(row => closure.compositionIds?.includes(row.id)),
    shotTakes: project.shotTakes?.filter(row => closure.wholeShotIds?.includes(row.shotId)),
    sharedScenes: project.sharedScenes?.filter(row => linkedScenes.has(row.id)),
    shotTemplates: project.shotTemplates?.filter(row => closure.shotTemplateIds.includes(row.id)),
    animationSegments: project.animationSegments?.filter(row => closure.animationSegmentIds?.includes(row.id)),
    userMotionPresets: project.userMotionPresets?.filter(row => closure.motionPresetIds?.includes(row.id)),
    actionRecipes: project.actionRecipes?.filter(row => closure.actionRecipeIds?.includes(row.id)),
    universalMotions: project.universalMotions?.filter(row => closure.universalMotionIds?.includes(row.id)),
    createdAt: timestamp, updatedAt: timestamp,
  });
}
