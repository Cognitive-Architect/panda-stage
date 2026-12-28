import { expect, it, vi } from 'vitest';

const { expose, send } = vi.hoisted(() => ({ expose: vi.fn(), send: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { on: vi.fn(), send },
  webUtils: {},
}));
vi.mock('paper/dist/paper-core', () => {
  throw new Error('Sandboxed preloads must start without Paper.js');
});

vi.doMock('zod', () => {
  throw new Error('The isolated snapshot bridge uses structural guards only');
});
await import('../../src/preload/fla-static-snapshot');
vi.doUnmock('zod');

it('forwards only valid snapshot results without bootstrapping project schemas', () => {
  const [, snapshot] = expose.mock.calls.find(([name]) => name === 'pandaStageFlaSnapshotRenderer')!;
  const frame = { requestId: 'sample', width: 1, height: 1, pixelCount: 1, png: new Uint8Array([1]) };
  snapshot.renderResult({ ...frame, png: new Uint8Array() });
  snapshot.renderResult({ ...frame, sourceViewport: { x: 0, y: 0, width: 0, height: 1 } });
  expect(send).not.toHaveBeenCalled();
  snapshot.renderResult(frame);
  expect(send).toHaveBeenCalledExactlyOnceWith('fla:snapshot-render-result', frame);
});

await import('../../src/preload/index');

it('exposes the main bridge without loading drawing tools', () => {
  expect(expose).toHaveBeenCalledWith('pandaStage', expect.objectContaining({
    exportPreparation: expect.objectContaining({ prepare: expect.any(Function) }),
  }));
});
