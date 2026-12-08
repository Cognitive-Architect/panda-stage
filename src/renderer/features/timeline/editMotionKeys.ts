import type { Project } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export function editMotionKeys(
  snapshot: EditorProjectSnapshot,
  projectInstanceId: number | null,
  label: string,
  transform: (project: Project) => Project,
): Project {
  return editorProjectStore.editProject(transform, {
    label,
    guard: {
      snapshot,
      projectInstanceId,
      onStale: () => new Error('动作关键帧或工程状态已变化，请重新选择后再操作。'),
    },
  });
}
