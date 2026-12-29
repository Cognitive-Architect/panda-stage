import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import type { WindowPort } from '../../src/shared/ipc/window-port';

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

it('exposes only fixed main-window operations without loading drawing tools', async () => {
  const port = expose.mock.calls.find(([name]) => name === 'pandaStagePort')![1] as WindowPort;
  expect(port.calls[IPC_CHANNELS.EXPORT_PREPARATION_START]).toBeTypeOf('function');
  expect(port.calls).not.toHaveProperty(IPC_CHANNELS.HIDDEN_READY);
  expect(port.calls).not.toHaveProperty(IPC_CHANNELS.ASSET_IMPORT_DROPPED);
  expect(port.listen).not.toHaveProperty(IPC_CHANNELS.ARSENAL_ANIMATED_IMAGE);
  expect(port).not.toHaveProperty('invoke');
  expect(port).not.toHaveProperty('send');
  expect(port).not.toHaveProperty('on');
  await expect(port.calls[IPC_CHANNELS.APP_PING]([])).rejects.toThrow('Invalid request.');
  await expect(port.importDropped({ candidates: [{ sourcePath: 'C:/other' }] }, [{} as File])).rejects.toThrow();
});
