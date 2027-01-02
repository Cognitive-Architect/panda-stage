import { z } from 'zod';
import { ProjectSchema, type Project } from '../domain/models/project';

// Only ordinary edits: identity, Takes, approvals, source catalogs and removal
// still go through full staging (including the important-checkpoint queue).
const fields = ProjectSchema.shape;
export const RecoveryMetadataSchema = z.strictObject({
  name: fields.name.optional(),
  voiceProfiles: fields.voiceProfiles.optional(),
  subtitleStyles: fields.subtitleStyles.optional(),
  editorialSequences: fields.editorialSequences,
  activeEditorialSequenceId: fields.activeEditorialSequenceId,
  exportPreferences: fields.exportPreferences,
  directorPreferences: fields.directorPreferences,
  projectDefaults: fields.projectDefaults,
}).refine(value => Object.keys(value).length > 0 && Object.values(value).every(item => item !== undefined));

export function recoveryMetadataChanges(before: Project, next: Project) {
  const changes: z.infer<typeof RecoveryMetadataSchema> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(next)] as (keyof Project)[])) {
    if (key === 'shots' || key === 'updatedAt' ||
        (before[key] === next[key] && Object.hasOwn(before, key) === Object.hasOwn(next, key))) continue;
    if (!Object.hasOwn(RecoveryMetadataSchema.shape, key) || next[key] === undefined) return null;
    Object.assign(changes, { [key]: next[key] });
  }
  return Object.keys(changes).length ? changes : undefined;
}
