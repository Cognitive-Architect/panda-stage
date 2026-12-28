import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { cancelLayeredPsdImport, runningLayeredPsdOperation, pendingLayeredPsdOperation, runLayeredPsdImport } from '../../src/renderer/features/assets/layeredPsdImportFlow';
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

it('retires the cancel action when saving has started and settles the original PSD receipt once', async () => {
  const project = buildProject();
  store.open('saving.pandastage', project);
  const openInstanceId = store.getProjectInstanceId()!, operationId = randomUUID();
  const request = { project, projectRoot: 'saving.pandastage', baseRevision: 0, openInstanceId, operationId, shotId: IDS.shot };
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const job = runLayeredPsdImport(async () => {
    await waiting;
    return { ok: true, savedRevision: 1, operationId, project: { ...project, name: '完成保存' },
      characterId: randomUUID(), layerId: randomUUID(), matchedSlots: [], skinPartIds: [], warnings: [], omitted: [] };
  }, request);
  try {
    const cancel = vi.fn().mockResolvedValue({ cancelled: false, status: 'not-found' });
    const notify = vi.fn();
    await cancelLayeredPsdImport(cancel, operationId, notify);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('正在保存'));
    expect(runningLayeredPsdOperation(openInstanceId)).toBeUndefined();
    expect(pendingLayeredPsdOperation(openInstanceId)).toBe(operationId);
    expect(() => store.assertProjectOperationIdle()).toThrow();
    finish();
    expect(await job).toMatchObject({ ok: true, operationId });
    expect(store.getSnapshot()?.project.name).toBe('完成保存');
    expect(store.history.getSnapshot().undoCount).toBe(1);
  } finally { finish(); await job; store.clear(); }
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
