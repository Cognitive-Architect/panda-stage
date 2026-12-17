import type { GenesisScriptPerformanceBaseline } from '../models/genesisScriptSource';
import type { Shot } from '../models/shot';

/** A dialogue scope can trigger work on a different layer than its speaker. */
export function scriptReworkDialogueOptions(
  shot: Shot,
  layerId: string | undefined,
  performances: readonly GenesisScriptPerformanceBaseline[] = [],
) {
  const triggering = new Set<string>();
  if (layerId) {
    for (const row of performances) {
      if (row.layerId === layerId && row.dialogueId) triggering.add(row.dialogueId);
    }
    const eventsOnLayer = new Set(shot.timelineEvents.filter(event => event.layerId === layerId).map(event => event.id));
    for (const anchor of shot.dialogueAnchors ?? []) {
      if ((anchor.target.kind === 'event' && eventsOnLayer.has(anchor.target.eventId)) ||
          (anchor.target.kind === 'motion' && anchor.target.layerId === layerId)) triggering.add(anchor.dialogueId);
    }
  }
  return shot.dialogues.flatMap(line => {
    const triggerOnly = Boolean(layerId && line.speakerLayerId !== layerId);
    return !triggerOnly || triggering.has(line.id) ? [{ line, triggerOnly }] : [];
  });
}
