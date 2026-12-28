import type { autorigInvoke } from '../../../shared/ipc/invoke/autorig';
import type { ContractInvoke, ContractRequest, ContractResponse } from '../../../shared/ipc/invoke-contract';
import { editorProjectStore, type EditorProjectOperationLease } from '../../stores/EditorProjectStore';

type Request = ContractRequest<typeof autorigInvoke.importLayeredPsd>;
type Reply = ContractResponse<typeof autorigInvoke.importLayeredPsd>;
type Invoke = ContractInvoke<typeof autorigInvoke.importLayeredPsd>;
type Pending = { request: Request; lease: EditorProjectOperationLease; running: boolean; submitting: boolean };
let pending: Pending | undefined;

export function pendingLayeredPsdOperation(instance: number | null): string | undefined {
  return pending?.request.openInstanceId === instance ? pending.request.operationId : undefined;
}

export function runningLayeredPsdOperation(instance: number | null): string | undefined {
  return pending?.submitting ? pendingLayeredPsdOperation(instance) : undefined;
}

export async function cancelLayeredPsdImport(
  cancel: ContractInvoke<typeof autorigInvoke.cancelJob>, jobId: string, notify: (message: string) => void,
): Promise<void> {
  const operation = pending;
  const active = () => pending === operation && runningLayeredPsdOperation(editorProjectStore.getProjectInstanceId()) === jobId;
  if (!operation || !active()) return;
  try {
    const reply = await cancel({ jobId });
    if (!reply.cancelled && active()) {
      operation.submitting = false;
      notify('正在保存，无法取消。');
    }
  } catch {
    if (active()) notify('取消请求未送达，请重试。');
  }
}

const unknown = (operationId: string) => ({ ok: false as const, uncertain: true as const,
  message: `无法确认 PSD 是否保存。请查询原操作 ${operationId}，不要重复导入。` });

export async function runLayeredPsdImport(invoke: Invoke, request: Request): Promise<Reply> {
  const store = editorProjectStore;
  if (pending && store.getProjectInstanceId() !== pending.request.openInstanceId) pending = undefined;
  if (pending && pending.request.operationId !== request.operationId) return unknown(pending.request.operationId);
  const existing = pending;
  if (existing?.running) return unknown(request.operationId);
  const operation = existing ?? {
    request, running: false, submitting: false,
    lease: store.acquireProjectOperationLease({ projectRoot: request.projectRoot, projectId: request.project.id,
      revision: request.baseRevision, openInstanceId: request.openInstanceId }),
  };
  pending = operation;
  operation.running = true;
  const query = () => invoke({ ...operation.request, checkOnly: true });
  const finish = (reply: Reply): boolean => {
    if (reply?.ok) {
      if (reply.operationId !== operation.request.operationId || reply.project.id !== operation.request.project.id ||
          reply.savedRevision !== operation.request.baseRevision + 1 ||
          store.getProjectInstanceId() !== operation.request.openInstanceId) return false;
      store.acceptSavedProjectCommand(operation.lease, reply.project, reply.savedRevision, '导入 PSD 分层角色');
    } else if (reply?.uncertain) return false;
    store.releaseProjectOperationLease(operation.lease);
    if (pending === operation) pending = undefined;
    return true;
  };
  try {
    if (!existing) {
      try {
        operation.submitting = true;
        const reply = await invoke(operation.request);
        if (finish(reply)) return reply;
      } catch { /* Only read the original operation, never submit another import. */ }
      finally { operation.submitting = false; }
    }
    try {
      const reply = await query();
      if (reply !== null && finish(reply)) return reply;
    } catch { /* Keep the operation lease and original request for explicit reconciliation. */ }
    return unknown(request.operationId);
  } finally {
    operation.running = false;
  }
}
