import type { SceneCutEdit } from '../../domain/models/editorialCameraCut';
import { editSceneCut } from '../../domain/services/EditorialCameraCutService';
import type { EditorProjectStore } from '../stores/EditorProjectStore';

export function createPreviewSceneCutEditor(store: EditorProjectStore) {
  let expected = store.getSnapshot();
  const instanceId = store.getProjectInstanceId();
  return (edit: SceneCutEdit): string => {
    if (!expected || store.getEditingSnapshot() !== expected || store.getProjectInstanceId() !== instanceId)
      return '当前试剪已变化，请重新打开后再写此帧。';
    try {
      const result = store.editProjectWithResult(project => {
        const { project: next, sourceTimeMs } = editSceneCut(project, edit);
        return { project: next, value: sourceTimeMs };
      }, '写入摄影切点');
      const committed = store.getSnapshot();
      if (committed?.project === result.project && store.getProjectInstanceId() === instanceId) expected = committed;
      return '已写入原画格 ' + result.value + ' ms。此预览继续使用打开时版本，不重播声音。';
    } catch (error) {
      return error instanceof Error ? error.message : '不能写入该机位。';
    }
  };
}
