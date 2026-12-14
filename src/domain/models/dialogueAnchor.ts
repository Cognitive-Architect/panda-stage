import { z } from 'zod';
import { IdSchema } from './common';
import type { Shot } from './shot';

export const DialogueAnchorSchema = z.strictObject({
  id: IdSchema,
  dialogueId: IdSchema,
  edge: z.enum(['start', 'end']),
  offsetMs: z.number().int().safe(),
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('event'), eventId: IdSchema }),
    z.strictObject({ kind: z.literal('motion'), layerId: IdSchema, keyCount: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('camera'), keyCount: z.number().int().positive() }),
  ]),
});
export type DialogueAnchor = z.infer<typeof DialogueAnchorSchema>;

export function dialogueAnchorTargetTimes(shot: Shot, { id, target }: DialogueAnchor, includeRetained = false): number[] {
  const retained = includeRetained ? shot.retainedBeyondDuration : undefined;
  if (target.kind === 'event') {
    const event = shot.timelineEvents.find(event => event.id === target.eventId) ?? retained?.timelineEvents.find(event => event.id === target.eventId);
    return event && shot.layers.some(layer => layer.id === event.layerId) ? [event.startMs] : [];
  }
  const tracks = target.kind === 'motion'
    ? shot.layers.find(layer => layer.id === target.layerId)?.shotMotion?.tracks ?? [] : [];
  const keys = target.kind === 'camera' ? (shot.camera?.keys ?? []) : tracks
    .filter(track => track.target.kind === 'layer').flatMap(track => track.keys);
  const hiddenKeys = target.kind === 'camera'
    ? (retained?.cameraKeys ?? []).filter(hidden => !keys.some(key => key.timeMs === hidden.timeMs))
    : (retained?.motionKeys ?? []).flatMap(entry =>
        entry.layerId === target.layerId && entry.target.kind === 'layer' && !tracks.some(track =>
          track.target.kind === 'layer' && track.property === entry.property && track.keys.some(key => key.timeMs === entry.key.timeMs))
          ? [entry.key] : []);
  const times = [...keys, ...hiddenKeys].filter(key => key.dialogueAnchorId === id).map(key => key.timeMs);
  return times.length === target.keyCount ? times.sort((a, b) => a - b) : [];

}

export function withoutDialogueAnchorKey<T extends { dialogueAnchorId?: string }>(key: T): T {
  if (!key.dialogueAnchorId) return key;
  const clean = { ...key };
  delete clean.dialogueAnchorId;
  return clean;
}

/** Drop broken ownership and derive the actual offset after any manual time edit. */
export function normalizeDialogueAnchors(shot: Shot): Shot {
  const dialogues = new Map(shot.dialogues.map(row => [row.id, row]));
  const usedEvents = new Set<string>();
  const usedIds = new Set<string>();
  const anchors = (shot.dialogueAnchors ?? []).flatMap(anchor => {
    const line = dialogues.get(anchor.dialogueId);
    if (!line || usedIds.has(anchor.id) || anchor.target.kind === 'event' && usedEvents.has(anchor.target.eventId)) return [];
    const origin = dialogueAnchorTargetTimes(shot, anchor, true)[0];
    if (origin === undefined) return [];
    usedIds.add(anchor.id);
    if (anchor.target.kind === 'event') usedEvents.add(anchor.target.eventId);
    const offsetMs = origin - (anchor.edge === 'start' ? line.startMs : line.endMs);
    return [offsetMs === anchor.offsetMs ? anchor : { ...anchor, offsetMs }];
  });
  const valid = new Map(anchors.map(anchor => [anchor.id, anchor.target]));
  for (const layer of shot.layers) {
    for (const track of layer.shotMotion?.tracks ?? []) {
      for (const key of track.keys) {
        if (!key.dialogueAnchorId) continue;
        const target = valid.get(key.dialogueAnchorId);
        if (track.target.kind !== 'layer' || target?.kind !== 'motion' || target.layerId !== layer.id) {
          delete key.dialogueAnchorId;
        }
      }
    }
  }
  for (const key of shot.camera?.keys ?? []) {
    if (key.dialogueAnchorId && valid.get(key.dialogueAnchorId)?.kind !== 'camera') delete key.dialogueAnchorId;
  }
  for (const entry of shot.retainedBeyondDuration?.motionKeys ?? []) {
    const target = entry.key.dialogueAnchorId && valid.get(entry.key.dialogueAnchorId);
    if (entry.key.dialogueAnchorId && (!target || target.kind !== 'motion' ||
        entry.target.kind !== 'layer' || entry.layerId !== target.layerId)) delete entry.key.dialogueAnchorId;
  }
  for (const key of shot.retainedBeyondDuration?.cameraKeys ?? []) {
    if (key.dialogueAnchorId && valid.get(key.dialogueAnchorId)?.kind !== 'camera') delete key.dialogueAnchorId;
  }
  if (anchors.length) shot.dialogueAnchors = anchors;
  else delete shot.dialogueAnchors;
  return shot;
}
