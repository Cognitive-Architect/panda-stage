import { updateCharacterPartGraphicTransform } from '../../../domain/character-part-graphic-occurrence';
import type { AffineMatrix2D } from '../../../shared/affine-matrix';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { resolveFlaGraphicEditTarget, type FlaGraphicEditTarget } from '../canvas/flaGraphicEditScope';
import { timelineUiStore } from '../timeline/timelineUiStore';

export function commitNestedCharacterPartGraphicTransform(
  target: FlaGraphicEditTarget, nodePath: readonly string[], matrix: AffineMatrix2D,
): boolean {
  const part = target.partOccurrence;
  const parentScope = selectionStore.getCharacterInstanceEditScope();
  const scope = selectionStore.getStructuredEditScope();
  const snapshot = editorProjectStore.getSnapshot();
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  if (!part || !parentScope || !scope || scope.editMode !== 'instance' || !snapshot ||
    parentScope.projectInstanceId !== projectInstanceId || parentScope.shotId !== target.shotId ||
    parentScope.layerId !== target.layerId || shotStore.getCurrentShotId() !== target.shotId ||
    selectionStore.getSelectedLayerId() !== target.layerId ||
    selectionStore.getSelectedCharacterPartId() !== part.partId ||
    scope.partOccurrence?.partId !== part.partId ||
    scope.partOccurrence.sourceIdentity !== part.sourceIdentity) return false;
  const live = resolveFlaGraphicEditTarget({
    project: snapshot.project, projectRoot: snapshot.projectRoot, projectInstanceId,
    shot: snapshot.project.shots.find(shot => shot.id === target.shotId) ?? null,
    layerId: target.layerId, partOccurrence: part, shotTimeMs: timelineUiStore.getSnapshot().currentTimeMs,
  });
  if (!live?.partOccurrence || live.key !== target.key || scope.targetKey !== target.key ||
    live.exposureFrameOrdinal !== target.exposureFrameOrdinal ||
    live.frameOrdinal !== target.frameOrdinal || live.partOccurrence.shotTimeMs !== part.shotTimeMs ||
    live.partOccurrence.internalTimeMs !== part.internalTimeMs) return false;
  return editorProjectStore.editProjectWithResult(project => ({
    project: updateCharacterPartGraphicTransform(project, {
      shotId: target.shotId, layerId: target.layerId, partId: part.partId,
      sourceIdentity: part.sourceIdentity, shotTimeMs: part.shotTimeMs,
      frameOrdinal: target.frameOrdinal, nodePath, matrix,
    }),
    value: undefined,
  }), {
    label: '变换部件 Graphic 节点',
    guard: { snapshot, projectInstanceId: parentScope.projectInstanceId, onStale: () => new Error('当前 Graphic 部件已变化。') },
  }).changed;
}
