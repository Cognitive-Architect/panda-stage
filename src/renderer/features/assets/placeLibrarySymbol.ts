import type { FlaLibraryPrepared } from '../../../shared/fla-library-api';
import { editorProjectStore as store, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { commitFlaGraphicInstanceWithLease } from '../fla-import/fla-graphic-instance-import';
import type { TrialBox } from './arsenalStaging';

export type PlaceLibrarySymbol = (input: FlaLibraryPrepared, shotId: string, snapshot: EditorProjectSnapshot, placement?: TrialBox) => Promise<void>;

export async function placeLibrarySymbol(input: FlaLibraryPrepared, shotId: string, snapshot: EditorProjectSnapshot,
  synchronize: (snapshot: EditorProjectSnapshot) => Promise<void>, placement?: TrialBox) {
  const openInstanceId = store.getProjectInstanceId();
  const shot = snapshot.project.shots.find(item => item.id === shotId);
  const stale = '工程或镜头已变化，请重新确认。';
  if (!shot || openInstanceId === null || store.getSnapshot() !== snapshot) throw Error(stale);
  const api = window.pandaStage.fla;
  const startTimeMs = shotStore.getCurrentShotId() === shotId
    ? Math.min(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) : 0;
  const select = (layerId?: string | null) => {
    if (store.getProjectInstanceId() !== openInstanceId || !layerId) return;
    if (shotStore.getCurrentShotId() !== shotId) shotStore.select(shotId);
    selectionStore.select(layerId);
  };
  if (input.mode === 'graphic') {
    const response = await commitFlaGraphicInstanceWithLease({ store, snapshot, openInstanceId, shotId,
      placement, preview: input.plan, unitId: input.plan.unitId, startTimeMs, commandLabel: '放入原生元件',
      staleSnapshotMessage: stale, mismatchedSessionMessage: stale, beforeCommit: synchronize,
      commitGraphicInstance: request => api.commitGraphicInstance(request) });
    select(response.layerId);
    return;
  }
  const { projectRoot, project, revision: baseRevision } = snapshot;
  const lease = store.acquireProjectOperationLease({ projectRoot, projectId: project.id, revision: baseRevision, openInstanceId });
  try {
    await synchronize(snapshot);
    if (store.getSnapshot() !== snapshot) throw Error(stale);
    const common = { version: 1, projectRoot, project, baseRevision, confirmed: true } as const;
    const result = input.mode === 'snapshot'
      ? await api.staticSnapshotCommit({ ...common, format: 'fla-static-snapshot-commit', sessionId: input.sessionId,
        confirmedPreviewRequestId: input.confirmedPreviewRequestId, target: input.target, source: input.source,
        preview: input.preview, placement: { shotId, ...placement } })
      : await api.frameSequenceCommit({ ...common, format: 'fla-frame-sequence-commit', ...input.manifest,
        confirmedSequenceRequestId: input.manifest.sequence.requestId, importAsAnimation: true,
        placement: { shotId, startTimeMs, ...placement } });
    if (!result.ok) throw Error(result.error.message);
    if (result.placement?.shotId !== shotId || result.baseRevision !== baseRevision) {
      throw Error('未能核对入镜结果，请先查看已保存的镜头。');
    }
    store.acceptSavedProjectCommand(lease, result.project, result.savedRevision,
      input.mode === 'snapshot' ? '放入 FLA 静帧' : '放入 FLA 逐帧动画');
    select(result.placement.layerId);
  } finally { store.releaseProjectOperationLease(lease); }
}
