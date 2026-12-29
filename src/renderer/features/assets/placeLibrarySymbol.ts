import type { FlaLibraryPrepared } from '../../../shared/fla-library-api';
import { editorProjectStore as store, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { commitFlaGraphicInstanceWithLease } from '../fla-import/fla-graphic-instance-import';
import { isTrialPartSelectionCurrent, type TrialDestination } from './arsenalDrag';
import type { TrialBox } from './arsenalStaging';

export type PlaceLibrarySymbol = (input: FlaLibraryPrepared, shotId: string, snapshot: EditorProjectSnapshot, placement?: TrialBox, destination?: TrialDestination) => Promise<void>;

export async function placeLibrarySymbol(input: FlaLibraryPrepared, shotId: string, snapshot: EditorProjectSnapshot,
  synchronize: (snapshot: EditorProjectSnapshot) => Promise<void>, placement?: TrialBox, destination?: TrialDestination,
  confirmFullFrame?: (description: string) => Promise<boolean>) {
  const openInstanceId = store.getProjectInstanceId();
  const navigationGeneration = shotStore.getNavigationGeneration();
  const shot = snapshot.project.shots.find(item => item.id === shotId);
  const stale = '工程或镜头已变化，请重新确认。';
  if (!shot || openInstanceId === null || store.getSnapshot() !== snapshot) throw Error(stale);
  const api = window.pandaStage.fla;
  const targetCurrent = () => {
    if (store.getSnapshot() !== snapshot || store.getProjectInstanceId() !== openInstanceId) return false;
    if (!destination) return shotStore.getNavigationGeneration() === navigationGeneration;
    if (shotStore.getCurrentShotId() !== shotId || shotStore.getNavigationGeneration() !== navigationGeneration) return false;
    if (destination.kind !== 'part') return true;
    const ui = timelineUiStore.getSnapshot();
    return isTrialPartSelectionCurrent(destination.selection) &&
      ui.currentTimeMs === (destination.playheadMs ?? destination.timeMs) && ui.characterMotionAutoKey === destination.autoKey;
  };
  if (!targetCurrent()) throw Error(stale);
  if (destination?.kind === 'part' && ((input.mode !== 'graphic' && input.mode !== 'definition') || destination.autoKey && (destination.timeMs < 0 || destination.timeMs >= shot.durationMs))) throw Error('换件须选择可用的原生元件。');
  if (destination?.kind === 'timeline' && (input.mode === 'snapshot' || destination.timeMs < 0 || destination.timeMs >= shot.durationMs))
    throw Error('请选择时间轴范围内的动态片段。');
  const startTimeMs = destination?.kind === 'timeline' || destination?.kind === 'part' ? destination.timeMs :
    shotStore.getCurrentShotId() === shotId ? Math.min(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) : 0;
  const beforeCommit = async (current: EditorProjectSnapshot) => {
    await synchronize(current);
    if (!targetCurrent()) throw Error(stale);
  };
  const select = (layerId?: string | null) => {
    if (store.getProjectInstanceId() !== openInstanceId || !layerId || destination && (shotStore.getCurrentShotId() !== shotId || shotStore.getNavigationGeneration() !== navigationGeneration)) return;
    if (shotStore.getCurrentShotId() !== shotId) shotStore.select(shotId);
    selectionStore.select(layerId);
  };
  if (input.mode === 'graphic' || input.mode === 'definition') {
    const response = await commitFlaGraphicInstanceWithLease({ store, snapshot, openInstanceId, shotId,
      placement: destination?.kind === 'part' ? undefined : placement,
      ...(destination?.kind === 'part' && { partReplacement: { layerId: destination.layerId, partId: destination.partId, autoKey: destination.autoKey } }),
      ...((destination?.kind === 'timeline' || destination?.kind === 'canvas' && destination.prop) && { insertNewInstance: true as const }),
      preview: input.plan, unitId: input.plan.unitId, startTimeMs,
      commandLabel: destination?.kind === 'part' ? '采用角色换件' : destination?.kind === 'timeline' ? '插入原生动画片段' : '放入原生元件',
      staleSnapshotMessage: stale, mismatchedSessionMessage: stale, beforeCommit, confirmFullFrame,
      commitGraphicInstance: request => api.commitGraphicInstance(request) });
    if (destination?.kind !== 'part') select(response.layerId);
    return;
  }
  const { projectRoot, project, revision: baseRevision } = snapshot;
  const lease = store.acquireProjectOperationLease({ projectRoot, projectId: project.id, revision: baseRevision, openInstanceId });
  try {
    await beforeCommit(snapshot);
    if (store.getSnapshot() !== snapshot) throw Error(stale);
    const common = { version: 1, projectRoot, project, baseRevision, confirmed: true } as const;
    const result = input.mode === 'snapshot'
      ? await api.staticSnapshotCommit({ ...common, format: 'fla-static-snapshot-commit', sessionId: input.sessionId,
        confirmedPreviewRequestId: input.confirmedPreviewRequestId, target: input.target, source: input.source,
        preview: input.preview, placement: { shotId, ...placement } })
      : await api.frameSequenceCommit({ ...common, format: 'fla-frame-sequence-commit', ...input.manifest,
        confirmedSequenceRequestId: input.manifest.sequence.requestId, importAsAnimation: true,
        placement: { shotId, startTimeMs, ...placement, ...(destination?.kind === 'timeline' && { timelineInsert: true as const }) } });
    if (!result.ok) throw Error(result.error.message);
    if (result.placement?.shotId !== shotId || result.baseRevision !== baseRevision) {
      throw Error('未能核对入镜结果，请先查看已保存的镜头。');
    }
    store.acceptSavedProjectCommand(lease, result.project, result.savedRevision,
      input.mode === 'snapshot' ? '放入 FLA 静帧' : '放入 FLA 逐帧动画');
    select(result.placement.layerId);
  } finally { store.releaseProjectOperationLease(lease); }
}
