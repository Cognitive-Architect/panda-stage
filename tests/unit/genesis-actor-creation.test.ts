import { expect, it, vi } from 'vitest';
import { buildProject } from './domain/testProject';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import type { GenesisActorRequest, GenesisActorResponse } from '../../src/shared/genesis-actor-api';

const actor = { name: '内置演员', template: 'image', color: 'jade', placeholder: true } as const;

function harness() {
  const store = new EditorProjectStore();
  store.open('D:/genesis.pandastage', buildProject());
  const controller = new GenesisActorCreationController(store);
  const sync = vi.fn(async () => undefined);
  const committed = (request: GenesisActorRequest): GenesisActorResponse => {
    const voiceProfileId = crypto.randomUUID();
    return {
      ok: true, characterId: request.operationId, operationId: request.operationId,
      savedRevision: request.baseRevision + 1, project: { ...request.project,
        characters: [...request.project.characters, { ...request.project.characters[0]!, id: request.operationId,
          name: actor.name, defaultVoiceProfileId: voiceProfileId }],
        voiceProfiles: [...request.project.voiceProfiles, { ...request.project.voiceProfiles[0]!,
          id: voiceProfileId, characterId: request.operationId }],
      },
    };
  };
  return { store, controller, sync, committed };
}

it('keeps the lease and the same ID after lost acknowledgements; queries never repeat the write', async () => {
  const { store, controller, sync, committed } = harness();
  const present = vi.fn(() => true);
  const invoke = vi.fn<(request: GenesisActorRequest) => Promise<GenesisActorResponse>>()
    .mockRejectedValueOnce(new Error('lost acknowledgement'))
    .mockRejectedValueOnce(new Error('query unavailable'))
    .mockImplementation(async request => committed(request));
  await controller.start(actor, sync, invoke, present);
  expect(controller.getSnapshot().kind).toBe('unknown');
  expect(() => store.assertProjectOperationIdle()).toThrow();
  await controller.start(actor, sync, invoke, present);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(store.getSnapshot()?.revision).toBe(0);
  await controller.query();
  await controller.query();
  expect(invoke.mock.calls.map(([request]) => request.checkOnly ?? false)).toEqual([false, true, true]);
  expect(new Set(invoke.mock.calls.map(([request]) => request.operationId)).size).toBe(1);
  expect(present).not.toHaveBeenCalled();
  expect(controller.getSnapshot()).toMatchObject({ kind: 'created', message: '已创建“内置演员”，可在角色库中查看。' });
  expect(() => store.assertProjectOperationIdle()).not.toThrow();
  expect(store.getSnapshot()?.revision).toBe(1);
  expect(store.history.getSnapshot().undoCount).toBe(1);
});

it('holds a Main uncertain response or mismatched receipt and releases only on a definitive result', async () => {
  const { store, controller, sync, committed } = harness();
  const invoke = vi.fn<(request: GenesisActorRequest) => Promise<GenesisActorResponse>>()
    .mockResolvedValueOnce({ ok: false, uncertain: true, message: '待核对' })
    .mockImplementationOnce(async request => ({ ...committed(request), operationId: crypto.randomUUID() }))
    .mockResolvedValueOnce({ ok: false, message: '确认未保存' });
  await controller.start(actor, sync, invoke, () => false);
  expect(controller.getSnapshot().kind).toBe('unknown');
  expect(() => store.assertProjectOperationIdle()).toThrow();
  await controller.query();
  expect(controller.getSnapshot()).toMatchObject({ kind: 'failed', message: '确认未保存' });
  expect(() => store.assertProjectOperationIdle()).not.toThrow();
  expect(store.history.getSnapshot().undoCount).toBe(0);
});

it('does not double-notify success when the original view displays it, and owns errors after navigation', async () => {
  const { store, controller, sync, committed } = harness();
  const present = vi.fn(() => true);
  await controller.start(actor, sync, async request => committed(request), present);
  expect(controller.getSnapshot()).toEqual({ kind: 'idle' });
  expect(present).toHaveBeenCalledOnce();

  let resolve!: (value: GenesisActorResponse) => void;
  const reply = new Promise<GenesisActorResponse>(done => { resolve = done; });
  const operation = controller.start(actor, sync, () => reply, () => false);
  resolve({ ok: false, message: '本次写入失败' });
  await operation;
  expect(controller.getSnapshot()).toMatchObject({ kind: 'failed', message: '本次写入失败' });
  expect(store.history.getSnapshot().undoCount).toBe(1);
});

it('does not invoke Main or keep a blocking lease when synchronization failed before submission', async () => {
  const { store, controller } = harness();
  const invoke = vi.fn();
  await controller.start(actor, async () => { throw new Error('同步失败'); }, invoke, () => false);
  expect(invoke).not.toHaveBeenCalled();
  expect(() => store.assertProjectOperationIdle()).not.toThrow();
  expect(controller.getSnapshot()).toMatchObject({ kind: 'failed', message: '同步失败' });
});
