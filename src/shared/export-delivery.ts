import { z } from 'zod';
import type { ExportOutputConfiguration } from './export-output-profile';
import type { ActorDeliveryBatch } from './actor-delivery';
import type { Project, Shot } from '../domain/models';
import { readShotTake, shotTakeOverrides } from '../domain/services/RehearsalChanges';
import { AudioClipRoleSchema } from '../domain/models/audio';
import { DialogueSchema } from '../domain/models/dialogue';

export const CopyNames = { clean: '无字幕', unvoiced: '无配音', proof: '审片' } as const;
export const DeliveryPurposeSchema = z.enum(['review', 'delivery']);
export type DeliveryPurpose = z.infer<typeof DeliveryPurposeSchema>;
/** Existing proof copy preset, shared by preview of the requested settings and Main. */
export function proofDeliveryOutput(output: ExportOutputConfiguration): ExportOutputConfiguration {
  const scale = Math.min(1, 960 / Math.max(output.width, output.height));
  const resize = (pixels: number) => Math.max(2, Math.round((pixels * scale) / 2) * 2);
  return { ...output, width: resize(output.width), height: resize(output.height), quality: 'compact', videoBitrateKbps: undefined };
}

export const DeliveryCopySchema = z.enum(['clean', 'unvoiced', 'proof']);
export type DeliveryCopy = z.infer<typeof DeliveryCopySchema>;
export const DeliveryFormatSchema = z.enum(['gif', 'png-sequence']);
export type DeliveryFormat = z.infer<typeof DeliveryFormatSchema>;

export const DeliveryMutedRolesSchema = z.array(AudioClipRoleSchema);

export const DeliveryOptionsSchema = z.strictObject({
  hideSubtitles: z.boolean().optional(),
  subtitleAnchorY: z.number().min(0).max(1).optional(),
  mutedRoles: DeliveryMutedRolesSchema.optional(),
  hideLayers: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).optional(),
});
const TakeDialoguesSchema = z.array(DialogueSchema);

export type DeliveryOptions = z.infer<typeof DeliveryOptionsSchema>;
export interface EditorDelivery { purpose?: DeliveryPurpose; edition?: DeliveryOptions; copies?: DeliveryCopy[]; portraitProfileId?: string; formats?: DeliveryFormat[]; actorBatch?: ActorDeliveryBatch }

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
  const changesCaptions = options.hideSubtitles || options.subtitleAnchorY !== undefined;
  const projectCaptions = (shot: Shot) => ({
    ...shot,
    dialogues: shot.dialogues.map(line => options.hideSubtitles ? { ...line, subtitleHidden: true } :
      { ...line, subtitleAnchorY: options.subtitleAnchorY }),
  });
  const byShotId = changesCaptions && project.shotTakes?.length ? new Map(project.shots.map(shot => [shot.id, shot])) : undefined;
  return { ...project,
    // Scope projection follows live composition definitions and alternate take
    // overrides, so altering the ordinary Shot alone cannot suppress them.
    compositions: changesCaptions ? project.compositions?.map(composition => ({
      ...composition, content: projectCaptions(composition.content),
    })) : project.compositions,
    shotTakes: changesCaptions ? project.shotTakes?.map(set => {
      const base = byShotId?.get(set.shotId);
      if (!base) return set;
      const projected = projectCaptions(base);
      return { ...set, takes: set.takes.map(take => {
        const isDialogue = ({ path: [root] }: typeof take.overrides[number]) => root && 'field' in root && root.field === 'dialogues';
        const dialogues = take.overrides.filter(isDialogue);
        if (!dialogues.length) return take;
        // A loadable, dormant take can contain obsolete selectors or values.
        // Keep the original delta: it must still fail if a scope selects it,
        // but must not block a cut that never resolves the take.
        let alternate: Shot;
        try {
          alternate = readShotTake(base, dialogues);
        } catch {
          return take;
        }
        if (!TakeDialoguesSchema.safeParse(alternate.dialogues).success) return take;
        return { ...take, overrides: [...take.overrides.filter(override => !isDialogue(override)),
          ...shotTakeOverrides(projected, projectCaptions(alternate))] };
      }) };
    }) : project.shotTakes,
    editorialSequences: changesCaptions ? project.editorialSequences?.map(sequence => ({
      ...sequence, subtitleCues: options.hideSubtitles ? [] : sequence.subtitleCues?.map(cue => ({ ...cue, anchorY: options.subtitleAnchorY })),
    })) : project.editorialSequences,
    shots: project.shots.map(source => {
      const shot = changesCaptions ? projectCaptions(source) : source;
      const ids = hidden.get(shot.id);
      return { ...shot,
        layers: ids ? shot.layers.map(layer => ids.has(layer.id) ? { ...layer, visible: false } : layer) : shot.layers,
        audioClips: muted.size ? shot.audioClips.map(clip =>
          muted.has(clip.role) ? { ...clip, volume: 0 } : clip) : shot.audioClips,
      };
    }),
  };
}

export function deliveryPicture(project: Project, options: DeliveryOptions): Project {
  return deliveryProject(project, { ...options, mutedRoles: undefined });
}
