import { useSyncExternalStore } from 'react';
import type { planMixedEpisodeSheet } from '../../domain/scene/mixedEpisodeCompile';
import { editorProjectStore as editor, type EditorProjectSnapshot } from './EditorProjectStore';

export type EpisodePlanReceipt = ReturnType<typeof planMixedEpisodeSheet>['receipt'];
type Plan = { snapshot: EditorProjectSnapshot; instanceId: number; receipt: EpisodePlanReceipt };

// The shots tab may be closed when the command returns. Keep one receipt for
// this edit only, independent of the optional player and the undo history.
let latest: Plan | null = null;
const read = () => latest;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(plan: Plan | null) {
  latest = plan;
  for (const listener of listeners) listener();
}
function matches(plan: Plan, snapshot: EditorProjectSnapshot | null) {
  return plan.instanceId === editor.getProjectInstanceId() && plan.snapshot.project === snapshot?.project &&
    plan.snapshot.projectRoot === snapshot.projectRoot && plan.snapshot.revision === snapshot.revision;
}
editor.subscribe(() => {
  if (latest && !matches(latest, editor.getSnapshot())) publish(null);
});

export function rememberEpisodePlan(plan: Plan) {
  if (matches(plan, editor.getSnapshot())) publish(plan);
}
export function useEpisodePlan(snapshot: EditorProjectSnapshot) {
  const plan = useSyncExternalStore(subscribe, read, read);
  return plan && matches(plan, snapshot) ? plan.receipt : null;
}
