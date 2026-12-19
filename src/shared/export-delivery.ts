import { z } from 'zod';
import type { Project } from '../domain/models';
import { AudioClipRoleSchema } from '../domain/models/audio';

export const CopyNames = { clean: '无字幕', unvoiced: '无配音', proof: '审片' } as const;
export const DeliveryCopySchema = z.enum(['clean', 'unvoiced', 'proof']);
export type DeliveryCopy = z.infer<typeof DeliveryCopySchema>;

export const DeliveryMutedRolesSchema = z.array(AudioClipRoleSchema);

export const DeliveryOptionsSchema = z.strictObject({
  hideSubtitles: z.boolean().optional(),
  subtitleAnchorY: z.number().min(0).max(1).optional(),
  mutedRoles: DeliveryMutedRolesSchema.optional(),
  hideLayers: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).optional(),
});
export type DeliveryOptions = z.infer<typeof DeliveryOptionsSchema>;
export interface EditorDelivery { edition?: DeliveryOptions; copies?: DeliveryCopy[] }

/** Project a live preview or a particular cut of the captured content.
 * Formal deliveries apply muted roles separately in the mixer. */
export function deliveryProject(project: Project, options?: DeliveryOptions): Project {
  if (!options) return project;
  const muted = new Set(options.mutedRoles);
  const hidden = new Map<string, Set<string>>();
  for (const { shotId, layerId } of options.hideLayers ?? []) {
    if (!project.shots.find(shot => shot.id === shotId)?.layers.some(layer => layer.id === layerId)) {
      throw new Error('DELIVERY_LAYER_CHANGED');
    }
    const ids = hidden.get(shotId) ?? new Set<string>();
    ids.add(layerId);
    hidden.set(shotId, ids);
  }
  return { ...project,
    editorialSequences: options.hideSubtitles || options.subtitleAnchorY !== undefined ? project.editorialSequences?.map(sequence => ({
      ...sequence, subtitleCues: options.hideSubtitles ? [] : sequence.subtitleCues?.map(cue => ({ ...cue, anchorY: options.subtitleAnchorY })),
    })) : project.editorialSequences,
    shots: project.shots.map(shot => {
    const ids = hidden.get(shot.id);
    return { ...shot,
      layers: ids ? shot.layers.map(layer => ids.has(layer.id) ? { ...layer, visible: false } : layer) : shot.layers,
      dialogues: options.hideSubtitles || options.subtitleAnchorY !== undefined
        ? shot.dialogues.map(line => options.hideSubtitles ? { ...line, subtitleHidden: true } :
          { ...line, subtitleAnchorY: options.subtitleAnchorY })
        : shot.dialogues,
      audioClips: muted.size ? shot.audioClips.map(clip =>
        muted.has(clip.role) ? { ...clip, volume: 0 } : clip) : shot.audioClips,
    };
  }) };
}

export function deliveryPicture(project: Project, options: DeliveryOptions): Project {
  return deliveryProject(project, { ...options, mutedRoles: undefined });
}
