import { z } from 'zod';
import type { Project } from './project';
import type { AudioAsset } from './asset';
import { EffectDriverSchema } from './effectCue';

const ms = z.int().nonnegative();
export const SoundSourceSchema = z.strictObject({
  assetId: z.uuid(), version: z.hash('sha256'), range: z.strictObject({ startMs: ms, endMs: ms }),
});
export const EventSoundSchema = SoundSourceSchema.extend({
  sourceMs: ms, offsetMs: z.int().min(-60000).max(60000).default(0),
  target: z.union([EffectDriverSchema, z.strictObject({ kind: z.literal('point'), timeMs: ms })]),
  mode: z.enum(['follow','fixed','relative']).default('follow'),
});
export type EventSound = z.infer<typeof EventSoundSchema>;

// Use the current source-version declaration. An old project's absence of
// metadata stays unknown; it never makes a restriction an approval.
export function recordingPermission(project: Project, asset: Pick<AudioAsset, 'id' | 'sha256'>) {
  return [...(project.partSourceEvidence??[])].reverse().find(note => note.projectId === project.id && note.assetId === asset.id &&
    note.version === asset.sha256 && note.declaration.use === 'project-use')?.declaration.decision ?? 'unknown';
}
