import { useSyncExternalStore } from 'react';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { resolveFlaGraphicEditTarget } from '../canvas/flaGraphicEditScope';
import { FlaGraphicChildTransform } from '../properties/FlaGraphicChildTransform';
import { FlaGraphicStructureTree } from '../properties/FlaGraphicStructureTree';
import { useStructuredGraphicSelection } from '../properties/useStructuredGraphicSelection';
import { timelineUiStore } from '../timeline/timelineUiStore';

export function CharacterPartGraphicEntry({ suspended = false }: { suspended?: boolean }) {
  const parentScope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const partId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterPartId);
  const { snapshot, target, scope } = useStructuredGraphicSelection();
  const time = useSyncExternalStore(timelineUiStore.subscribeTime, () => timelineUiStore.getSnapshot().currentTimeMs);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  if (!parentScope || !partId || !snapshot || parentScope.projectInstanceId !== projectInstanceId ||
    parentScope.shotId !== shotStore.getCurrentShotId() || parentScope.layerId !== selectionStore.getSelectedLayerId()) return null;
  if (target?.partOccurrence && scope) return <div hidden={suspended} inert={suspended || undefined}>
    <FlaGraphicStructureTree forceOpen />
    <FlaGraphicChildTransform />
  </div>;
  const shot = snapshot.project.shots.find(entry => entry.id === parentScope.shotId) ?? null;
  const eligible = resolveFlaGraphicEditTarget({
    project: snapshot.project, projectRoot: snapshot.projectRoot, projectInstanceId,
    shot, layerId: parentScope.layerId, partOccurrence: { partId }, shotTimeMs: time,
  });
  const occurrence = eligible?.partOccurrence;
  if (!eligible || !occurrence) return null;
  return <button type="button" className="fla-subtree-stage-button" data-testid="enter-character-part-graphic"
    disabled={suspended} onClick={() => {
      if (selectionStore.getCharacterInstanceEditScope() !== parentScope ||
        selectionStore.getSelectedCharacterPartId() !== partId ||
        editorProjectStore.getSnapshot() !== snapshot || timelineUiStore.getSnapshot().currentTimeMs !== time) return;
      selectionStore.setSelectedStructuredNodePath(null);
      selectionStore.setStructuredEditScope({
        targetKey: eligible.key, sessionKey: eligible.sessionKey, editMode: 'instance',
        frameOrdinal: eligible.frameOrdinal, path: occurrence.rootPath,
        partOccurrence: { partId: occurrence.partId, sourceIdentity: occurrence.sourceIdentity },
      });
    }}>
    编辑部件 Graphic
  </button>;
}
