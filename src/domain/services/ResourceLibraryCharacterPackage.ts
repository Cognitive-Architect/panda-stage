import { ProjectSchema, type Project } from '../models/project';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';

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
    assets: closure.assets, animations: closure.animations, characters: [character],
    voiceProfiles: closure.voiceProfiles, subtitleStyles: [project.subtitleStyles[0]!], shots: [],
    ...(motions?.length ? { universalMotions: motions } : {}),
    createdAt: timestamp, updatedAt: timestamp,
  });
}
