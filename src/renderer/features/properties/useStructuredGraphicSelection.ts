import { useSyncExternalStore } from 'react';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { resolveFlaGraphicEditTarget } from '../canvas/flaGraphicEditScope';
import {
  flaGraphicExposureSelectionFromContext,
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from '../timeline/timelineUiStore';

/**
 * Resolves the structured Graphic edit target for the Inspector. It must use
 * the same shared internal-timeline exposure selection as the Canvas so the
 * structure tree, Inspector, selection, and write path all point at one
 * authoritative authored frame. This is session UI state only: it never writes
 * the Project, dirty state, revision, or History.
 */
export function useStructuredGraphicSelection() {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const layerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const parentScope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const partId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterPartId);
  const scope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getStructuredEditScope);
  const shotTimeMs = useSyncExternalStore(timelineUiStore.subscribeCommittedTime,
    () => scope?.partOccurrence ? timelineUiStore.getCommittedTime() : undefined);
  const path = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedStructuredNodePath);
  const regionRef = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedStructuredRegionRef);
  const vertexEditActive = useSyncExternalStore(selectionStore.subscribe, selectionStore.isFlaShapeVertexEditActive);
  const selectedVertex = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedFlaShapeVertex);
  const shapeTweenHintEditActive = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.isFlaShapeTweenHintEditActive,
  );
  const internalContext = useSyncExternalStore<FlaGraphicInternalTimelineContext | null>(
    timelineUiStore.subscribeSettings,
    () => timelineUiStore.getSnapshot().flaGraphicInternalContext,
  );
  const exposure = flaGraphicExposureSelectionFromContext(internalContext, layerId);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const nested = scope?.partOccurrence;
  const partOccurrence = nested && parentScope?.projectInstanceId === projectInstanceId &&
    parentScope?.shotId === shotId && parentScope?.layerId === layerId &&
    nested?.partId === partId ? nested : null;
  const target = !nested || partOccurrence ? resolveFlaGraphicEditTarget({ project: snapshot?.project ?? null,
    projectRoot: snapshot?.projectRoot ?? null, projectInstanceId,
    shot: snapshot?.project.shots.find(shot => shot.id === shotId) ?? null, layerId,
    exposure, partOccurrence, shotTimeMs }) : null;
  return {
    snapshot,
    target,
    scope: target && scope?.targetKey === target.key ? scope : null,
    path,
    regionRef,
    vertexEditActive,
    selectedVertex,
    shapeTweenHintEditActive,
  };
}
