import type { GenesisActorInput } from '../../../domain/services/GenesisActorService';
import type { GenesisActorRequest } from '../../../shared/genesis-actor-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export async function createGenesisActorInEditor(
  actor: GenesisActorInput,
  sync: (snapshot: EditorProjectSnapshot) => Promise<unknown>,
): Promise<string> {
  const store = editorProjectStore;
  const snapshot = store.getSnapshot();
  const openInstanceId = store.getProjectInstanceId();
  if (!snapshot || openInstanceId === null) throw new Error('请先打开项目。');
  const request: GenesisActorRequest = {
    projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
    openInstanceId, operationId: crypto.randomUUID(), actor,
  };
  const lease = store.acquireProjectOperationLease({
    projectRoot: request.projectRoot, projectId: request.project.id,
    revision: request.baseRevision, openInstanceId,
  });
  try {
    await sync(snapshot);
    const create = window.pandaStage.assets.createGenesisActor;
    const response = await create(request).catch(async () => {
      return create({ ...request, checkOnly: true }).catch(() => null);
    });
    if (!response) throw new Error('无法确认创建结果，请重新打开项目核对后再试。');
    if (!response.ok) throw new Error(response.message);
    if (response.operationId !== request.operationId || response.characterId !== request.operationId
      || response.savedRevision !== snapshot.revision + 1
      || !response.project.characters.some(c => c.id === response.characterId)) {
      throw new Error('创建回执不匹配，请重新打开项目核对。');
    }
    store.acceptSavedProjectCommand(lease, response.project, response.savedRevision, '创建内置角色');
    return response.characterId;
  } finally {
    store.releaseProjectOperationLease(lease);
  }
}
