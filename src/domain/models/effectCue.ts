import { z } from 'zod';
import { ComicInstanceSchema } from './comicInstance';
import { IdSchema, NameSchema } from './common';
import { dialogueAnchorTargetTimes } from './dialogueAnchor';
import type { Shot } from './shot';

const ms = z.number().int().nonnegative().safe();
const edge = z.enum(['start', 'end']);
export const EffectDriverSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('event'), id: IdSchema, edge }),
  z.strictObject({ kind: z.literal('marker'), id: IdSchema }),
  z.strictObject({ kind: z.literal('dialogue'), id: IdSchema, edge }),
  z.strictObject({ kind: z.literal('dialogue-anchor'), id: IdSchema }),
  z.strictObject({ kind: z.literal('audio'), id: IdSchema, edge }),
]);
export type EffectDriver = z.infer<typeof EffectDriverSchema>;
const contactPoint = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
export const FootContactPhaseSchema = z.enum(['support', 'heel-lift', 'lift-off', 'passing', 'landing', 'pause']);
export const FootContactSchema = z.strictObject({
  layerId: IdSchema, side: z.enum(['left', 'right']), occurrence: ms.min(1),
  phase: FootContactPhaseSchema,
  origin: z.enum(['observed', 'inferred', 'borrowed', 'manual']),
  source: z.strictObject({
    version: NameSchema, frame: ms, fps: z.number().positive().finite(),
    kind: z.literal('gait-action').optional(),
  }),
  heel: contactPoint.optional(), forefoot: contactPoint.optional(),
  intentionalAirborne: z.literal(true).optional(),
});
export const FootContactEditSchema = FootContactSchema.extend({
  markerId: IdSchema.optional(), frame: ms.optional(),
  clearPoints: z.boolean().optional(),
  clearIntentionalAirborne: z.boolean().optional(),
  alignment: z.strictObject({ sourceStartFrame: ms, shotStartFrame: ms }).optional(),
  range: z.strictObject({ first: ms, last: ms }),
});
export type FootContactEdit = z.infer<typeof FootContactEditSchema>;
export type FootContact = z.infer<typeof FootContactSchema>;
export const TimelineMarkerSchema = z.strictObject({ id: IdSchema, name: NameSchema, timeMs: ms, footContact: FootContactSchema.optional(), comicInstance: ComicInstanceSchema.optional() });
export const EffectCueSchema = z.strictObject({
  id: IdSchema,
  name: NameSchema,
  driver: EffectDriverSchema,
  lastDriverMs: ms,
  sourceLayerId: IdSchema.optional(),
  anchorLayerId: IdSchema.optional(),
  layerIds: z.array(IdSchema).max(128),
  eventIds: z.array(IdSchema).max(2048),
  audioClipIds: z.array(IdSchema).max(128),
  lockedAudioClipIds: z.array(IdSchema).max(128).optional(),
  audioSyncOffsets: z.array(z.strictObject({
    clipId: IdSchema,
    offsetMs: z.number().int().min(-60_000).max(60_000),
  })).max(128).optional(),
  dialogueIds: z.array(IdSchema).max(128).optional(),
  parentKeys: z.array(z.strictObject({ layerId: IdSchema, timeMs: ms })).max(128).optional(),
  cameraKeyTimes: z.array(ms).max(128).optional(),
}).refine(cue => !cue.lockedAudioClipIds?.some(id => !cue.audioClipIds.includes(id)),
  'A timing lock must refer to audio belonging to this cue.')
  .refine(cue => !cue.audioSyncOffsets?.some(row => !cue.audioClipIds.includes(row.clipId)),
    'An audio sync offset must refer to audio belonging to this cue.');
export type EffectCue = z.infer<typeof EffectCueSchema>;

export const EffectRetimeAudioPolicySchema = z.array(z.strictObject({
  clipId: IdSchema, mode: z.enum(['follow', 'lock', 'detach']),
})).max(16).refine(rows => new Set(rows.map(row => row.clipId)).size === rows.length,
  'Each sound may have only one timing choice per cue edit.');
export type EffectRetimeAudioPolicy = z.infer<typeof EffectRetimeAudioPolicySchema>;

export function effectDriverTime(shot: Shot, driver: EffectDriver): number | undefined {
  if (driver.kind === 'marker') return shot.timelineMarkers?.find(row => row.id === driver.id)?.timeMs;
  if (driver.kind === 'dialogue-anchor') {
    const anchor = shot.dialogueAnchors?.find(row => row.id === driver.id);
    return anchor && dialogueAnchorTargetTimes(shot, anchor)[0];
  }
  const record = (driver.kind === 'event' ? shot.timelineEvents : driver.kind === 'audio' ? shot.audioClips : shot.dialogues)
    .find(row => row.id === driver.id);
  return record?.[driver.edge === 'start' ? 'startMs' : 'endMs'];
}

export function normalizeEffectCues(shot: Shot): Shot {
  if (!shot.effectCues?.length) return shot;
  const original=shot.effectCues;
  const layers = new Set(shot.layers.map(row => row.id));
  const events = new Set(shot.timelineEvents.map(row => row.id));
  const clips = new Set(shot.audioClips.map(row => row.id));
  const dialogues = new Set(shot.dialogues.map(row => row.id));
  const missing = new Map<string, EffectCue>();
  const cues = shot.effectCues.flatMap(cue => {
    if (effectDriverTime(shot, cue.driver) === undefined) {
      for (const id of cue.audioClipIds) missing.set(id,cue);
      return [];
    }
    const layerIds = cue.layerIds.filter(id => layers.has(id));
    const eventIds = cue.eventIds.filter(id => events.has(id));
    const audioClipIds = cue.audioClipIds.filter(id => clips.has(id));
    const lockedAudioClipIds = cue.lockedAudioClipIds?.filter(id => audioClipIds.includes(id));
    const audioSyncOffsets = cue.audioSyncOffsets?.filter(row => audioClipIds.includes(row.clipId));
    const dialogueIds = cue.dialogueIds?.filter(id => dialogues.has(id));
    const parentKeys = cue.parentKeys?.filter(ref => shot.layers.some(layer => layer.id === ref.layerId && layer.parentKeys?.some(key => key.timeMs === ref.timeMs)));
    const cameraKeyTimes = cue.cameraKeyTimes?.filter(time => shot.camera?.keys.some(key => key.timeMs === time));
    if (!layerIds.length && !eventIds.length && !audioClipIds.length && !dialogueIds?.length && !parentKeys?.length && !cameraKeyTimes?.length) return [];
    if (layerIds.length === cue.layerIds.length && eventIds.length === cue.eventIds.length && audioClipIds.length === cue.audioClipIds.length && lockedAudioClipIds?.length === cue.lockedAudioClipIds?.length && audioSyncOffsets?.length === cue.audioSyncOffsets?.length && dialogueIds?.length === cue.dialogueIds?.length && parentKeys?.length === cue.parentKeys?.length && cameraKeyTimes?.length === cue.cameraKeyTimes?.length) return [cue];
    return [{ ...cue, layerIds, eventIds, audioClipIds, ...(lockedAudioClipIds?.length ? { lockedAudioClipIds } : { lockedAudioClipIds: undefined }), ...(audioSyncOffsets?.length ? { audioSyncOffsets } : { audioSyncOffsets: undefined }), ...(dialogueIds?.length ? { dialogueIds } : { dialogueIds: undefined }), ...(parentKeys?.length ? { parentKeys } : { parentKeys: undefined }), cameraKeyTimes: cameraKeyTimes?.length ? cameraKeyTimes : undefined }];
  });
  // A deleted trigger leaves the authored sound at its last position. Keep
  // the old identity only as a reminder, never look up a trigger by name.
  if (missing.size) shot = { ...shot, audioClips: shot.audioClips.map(clip => {
    const prior=missing.get(clip.id);
    if (!prior || clip.role==='dialogue' || cues.some(cue=>cue.audioClipIds.includes(clip.id))) return clip;
    const impact=clip.startMs+(clip.syncPointSourceMs??clip.offsetMs)-clip.offsetMs;
    return { ...clip,missingSoundEvent:{driverId:prior.driver.id,lastDriverMs:prior.lastDriverMs,
      fixed:prior.lockedAudioClipIds?.includes(clip.id)??false,
      offsetMs:prior.audioSyncOffsets?.find(row=>row.clipId===clip.id)?.offsetMs??impact-prior.lastDriverMs} };
  }) };
  if (!cues.length) { const rest = { ...shot }; delete rest.effectCues; return rest; }
  return cues.length === original.length && cues.every((cue, i) => cue === original[i])
    ? shot : { ...shot, effectCues: cues };
}


/** A render-time proof may use already-authored cue followers only when the
 * live driver and every target reference still agree with the saved cue. */
export function hasVerifiedEffectCues(shot: Shot): boolean {
  const cues = shot.effectCues;
  if (!cues?.length) return true;
  const layerIds = new Set(shot.layers.map(layer => layer.id));
  const normalized = normalizeEffectCues(shot).effectCues;
  if (!normalized || normalized.length !== cues.length) return false;
  return cues.every((cue, i) =>
    normalized[i] === cue &&
    effectDriverTime(shot, cue.driver) === cue.lastDriverMs &&
    (!cue.sourceLayerId || layerIds.has(cue.sourceLayerId)) &&
    (!cue.anchorLayerId || layerIds.has(cue.anchorLayerId)));
}
