import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc-handlers';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

type Listener = (event: { sender: { id: number } }, payload: unknown) => void;
const events = vi.hoisted(() => new Map<string, Listener>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(), removeHandler: vi.fn(),
    on: (name: string, fn: Listener) => events.set(name, fn),
    removeListener: (name: string) => events.delete(name),
  },
}));

it('drops late export messages after a helper retires without interrupting the live window', () => {
  const current = { webContents: { id: 10 }, isDestroyed: () => false } as BrowserWindow;
  const markFrameReady = vi.fn(), markFrameFailed = vi.fn();
  const dispose = registerIpcHandlers({
    getMainWindow: () => null, getHiddenWindow: () => current,
    markHiddenReady: vi.fn(), markProbeLoaded: vi.fn(), markFrameReady, markFrameFailed, cancelExport: vi.fn(),
  });
  try {
    const ready = events.get(IPC_CHANNELS.EXPORT_FRAME_READY)!;
    const failed = events.get(IPC_CHANNELS.EXPORT_FRAME_FAILED)!;
    const retired = { sender: { id: 11 } };
    const frame = { frameIndex: 12 };
    ready(retired, frame);
    failed(retired, frame);
    expect(markFrameReady).not.toHaveBeenCalled();
    expect(markFrameFailed).not.toHaveBeenCalled();
    ready({ sender: current.webContents }, frame);
    expect(markFrameReady).toHaveBeenCalledExactlyOnceWith(10, frame);
  } finally {
    dispose();
  }
});
