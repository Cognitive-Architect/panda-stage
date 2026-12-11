import type { CompletionHealth } from '../../../domain/services/GenesisCompletionService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export async function inspectGenesisFiles(snapshot: EditorProjectSnapshot, instance: number, ids: readonly string[]) {
  const health: CompletionHealth = {};
  const ready = new Set<string>();
  for (let start = 0; start < ids.length; start += 40) {
    const response = await window.pandaStage.assets.genesisHealth({
      projectRoot: snapshot.projectRoot, projectId: snapshot.project.id, openInstanceId: instance, assetIds: ids.slice(start, start + 40),
    });
    if (!response.ok) throw new Error(response.message);
    for (const [id, state] of Object.entries(response.health)) {
      if (state === 'ready') ready.add(id);
      else health[id] = state;
    }
    if (editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) {
      throw new Error('工程内容已变化，请重新检查。');
    }
  }
  return { health, ready };
}
