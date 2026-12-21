import { isDeepStrictEqual } from 'node:util';
import type { Project } from '../../domain/models/project';
import type { Layer } from '../../domain/models/layer';
import { structuralChanges, withRehearsalSemantics, type RehearsalChange } from '../../domain/services/RehearsalChanges';
import { DirectorReceiptSchema, type DirectorReceipt } from '../../shared/desktop-automation-director-api';

function pose(layer: Layer) {
  const { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, shotMotion } = layer;
  return { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, shotMotion };
}

/** Keep only addressable differences on surviving local layers. Never copy media, sound or entire shots. */
export function savedPerformances(before: Project, after: Project, savedAt: number): DirectorReceipt[] {
  const receipts: DirectorReceipt[] = [];
  if (before.id !== after.id) return receipts;
  const previous = new Map(before.shots.map(row => [row.id, row]));
  for (const shot of after.shots) {
    const old = previous.get(shot.id);
    if (!old || shot.sharedSceneLink || old.sharedSceneLink) continue;
    const layers = new Map(old.layers.map(layer => [layer.id, layer]));
    for (const layer of shot.layers) {
      const prior = layers.get(layer.id);
      if (!prior || !isDeepStrictEqual(prior.source, layer.source) ||
          prior.parentLayerId !== layer.parentLayerId || !isDeepStrictEqual(prior.parentKeys, layer.parentKeys)) continue;
      const path = [{ field: 'shots' }, { id: shot.id }];
      const record = (kind: 'motion' | 'expression', changes: RehearsalChange[], timeMs?: number) => {
        if (!changes.length || changes.length > 512) return;
        const candidate = DirectorReceiptSchema.safeParse({
          id: crypto.randomUUID(), shotIds: [shot.id],
          title: layer.name.slice(0, 148) + (kind === 'expression' ? ' · 表情' : ' · 动作'),
          savedPerformance: { savedAt, layerId: layer.id, kind, timeMs },
          changes: JSON.parse(JSON.stringify(withRehearsalSemantics(before, after, changes))),
        });
        if (candidate.success) receipts.push(candidate.data);
      };
      if (layer !== prior) {
        const changes = structuralChanges(pose(prior), pose(layer), [...path, { field: 'layers' }, { id: layer.id }]);
        record('motion', changes, changes.flatMap(change => change.path.flatMap(key => 'timeMs' in key ? [key.timeMs] : []))[0]);
      }
      if (layer.source.kind === 'character') {
        const looks = (row: typeof shot) => row.timelineEvents.filter(event =>
          event.type === 'expression' && event.layerId === layer.id);
        const from = looks(old), to = looks(shot);
        const delta = structuralChanges(from, to, [...path, { field: 'timelineEvents' }]);
        const owner = delta[0]?.path[3];
        const time = owner && 'id' in owner ? [...to, ...from].find(event => event.id === owner.id)?.startMs : undefined;
        record('expression', delta, time);
      }
    }
  }
  return receipts;
}
