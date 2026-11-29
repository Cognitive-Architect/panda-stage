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
  const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const layerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const scope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getStructuredEditScope);
  const path = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedStructuredNodePath);
  const regionRef = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedStructuredRegionRef);
  const vertexEditActive = useSyncExternalStore(selectionStore.subscribe, selectionStore.isFlaShapeVertexEditActive);
  const selectedVertex = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedFlaShapeVertex);
  const shapeTweenHintEditActive = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.isFlaShapeTweenHintEditActive,
  );
  const internalContext = useSyncExternalStore<FlaGraphicInternalTimelineContext | null>(
    timelineUiStore.subscribe,
    () => timelineUiStore.getSnapshot().flaGraphicInternalContext,
  );
  const exposure = flaGraphicExposureSelectionFromContext(internalContext, layerId);
  const target = resolveFlaGraphicEditTarget({ project: snapshot?.project ?? null,
    projectRoot: snapshot?.projectRoot ?? null, projectInstanceId: editorProjectStore.getProjectInstanceId(),
    shot: snapshot?.project.shots.find(shot => shot.id === shotId) ?? null, layerId,
    exposure });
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
