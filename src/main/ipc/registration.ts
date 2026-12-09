import { ipcMain } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import type { IpcChannel } from '../../shared/ipc/channels';
import type { InvokeContract } from '../../shared/ipc/invoke-contract';

/** Anything that names the channel an invoke is bound to. */
type ChannelBinding = Pick<InvokeContract, 'channel'>;

/** A Main invoke handler: it validates the sender, then the payload, itself. */
export type IpcInvokeHandler = (
  event: IpcMainInvokeEvent,
  rawRequest: unknown,
) => unknown;

export interface IpcRegistrar {
  /**
   * Registers the channel named by a shared invoke contract. The handler keeps
   * its own sender check and its own request/response parse, because both must
   * stay inside the handler's error handling (C01-E-FINAL, #1630).
   */
  handle(binding: ChannelBinding, handler: IpcInvokeHandler): void;
  on<P>(channel: IpcChannel, listener: (event: IpcMainEvent, payload: P) => void): void;
  /** Removes exactly the handlers and listeners this registrar added. */
  dispose(): void;
}

/**
 * Collects the registrations of one IPC module and returns their exact
 * removal (C01-E, #1628).
 *
 * Each module used to end with a hand-maintained `removeHandler` /
 * `removeListener` list that had to stay in sync with the registrations above
 * it — a list that silently leaks a handler when someone adds a channel and
 * forgets the closing block. The registrar keeps the same `ipcMain` calls, the
 * same per-module static whitelist, and the same teardown order; it only stops
 * the two lists from drifting apart.
 *
 * It is not a router: nothing iterates `IPC_CHANNELS`, a channel is only
 * registered where a module explicitly registers it, and no window gains a
 * capability by being enumerated here.
 */
export function createIpcRegistrar(): IpcRegistrar {
  const handlers: IpcChannel[] = [];
  const listeners: Array<{ channel: IpcChannel; listener: unknown }> = [];

  return {
    handle(binding, handler) {
      ipcMain.handle(binding.channel, handler);
      handlers.push(binding.channel);
    },
    on<P>(channel: IpcChannel, listener: (event: IpcMainEvent, payload: P) => void) {
      ipcMain.on(channel, listener);
      listeners.push({ channel, listener });
    },
    dispose() {
      for (const channel of handlers) ipcMain.removeHandler(channel);
      for (const { channel, listener } of listeners) {
        ipcMain.removeListener(channel, listener as Parameters<typeof ipcMain.on>[1]);
      }
      handlers.length = 0;
      listeners.length = 0;
    },
  };
}
