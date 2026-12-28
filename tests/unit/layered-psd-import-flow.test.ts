import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { runningLayeredPsdOperation, pendingLayeredPsdOperation, runLayeredPsdImport } from '../../src/renderer/features/assets/layeredPsdImportFlow';
import { buildProject, IDS } from './domain/testProject';

it('checks an ambiguous PSD response with the original request and applies the saved receipt once', async () => {
  const project = buildProject();
  store.open('psd-proof.pandastage', project);
  try {
    const request = { project, projectRoot: 'psd-proof.pandastage', baseRevision: 0,
      openInstanceId: store.getProjectInstanceId()!, operationId: randomUUID(), shotId: IDS.shot };
    const unknown = { ok: false as const, uncertain: true as const, message: 'saved result unknown' };
    const response = { ok: true as const, savedRevision: 1, operationId: request.operationId,
      project: { ...project, name: '保存后的工程' }, characterId: randomUUID(), layerId: randomUUID(),
      matchedSlots: [], skinPartIds: [], warnings: [], omitted: [] };
    const invoke = vi.fn().mockRejectedValueOnce(Error('reply lost'))
      .mockResolvedValueOnce(unknown).mockResolvedValueOnce(response);
    expect(await runLayeredPsdImport(invoke, request)).toMatchObject({ ok: false, uncertain: true });
    expect(pendingLayeredPsdOperation(request.openInstanceId)).toBe(request.operationId);
    expect(() => store.assertProjectOperationIdle()).toThrow();
    expect(await runLayeredPsdImport(invoke, { ...request, operationId: randomUUID() })).toMatchObject({ ok: false, uncertain: true });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await runLayeredPsdImport(invoke, request)).toEqual(response);
    expect(invoke.mock.calls).toEqual([[request], [{ ...request, checkOnly: true }], [{ ...request, checkOnly: true }]]);
    expect(store.getSnapshot()?.revision).toBe(1);
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(() => store.assertProjectOperationIdle()).not.toThrow();
  } finally { store.clear(); }
});

it('exposes only an active PSD attempt for cancellation and settles the original lease on rollback', async () => {
  const project = buildProject();
  store.open('cancel.pandastage', project);
  try {
    const request = { project, projectRoot: 'cancel.pandastage', baseRevision: 0,
      openInstanceId: store.getProjectInstanceId()!, operationId: randomUUID(), shotId: IDS.shot };
    const job = runLayeredPsdImport(async () => null, request);
    expect(runningLayeredPsdOperation(request.openInstanceId + 1)).toBeUndefined();
    expect(runningLayeredPsdOperation(request.openInstanceId)).toBe(request.operationId);
    expect(await job).toBeNull();
    expect(runningLayeredPsdOperation(request.openInstanceId)).toBeUndefined();
    expect(store.getSnapshot()?.revision).toBe(0);
    expect(store.history.getSnapshot().undoCount).toBe(0);
    store.assertProjectOperationIdle();
  } finally { store.clear(); }
});
