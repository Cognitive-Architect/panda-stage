import { contextBridge, ipcRenderer } from 'electron';
import {
  FlaWorkerErrorSchema,
  FlaWorkerProgressSchema,
  FlaWorkerResultSchema,
  FlaWorkerStartRequestSchema,
} from '../shared/fla-import-api';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { subscribeValidated } from './invoke';

const api = {
  ready(): void {
    ipcRenderer.send(IPC_CHANNELS.FLA_WORKER_READY);
  },
  onStart(callback: (request: unknown) => void): () => void {
    return subscribeValidated(
      IPC_CHANNELS.FLA_WORKER_START,
      (value) => {
        const parsed = FlaWorkerStartRequestSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      },
      callback,
    );
  },
  onCancel(callback: (sessionId: string) => void): () => void {
    return subscribeValidated(
      IPC_CHANNELS.FLA_WORKER_CANCEL,
      (value) => (typeof value === 'string' ? value : null),
      callback,
    );
  },
  progress(payload: unknown): void {
    const parsed = FlaWorkerProgressSchema.safeParse(payload);
    if (parsed.success) ipcRenderer.send(IPC_CHANNELS.FLA_WORKER_PROGRESS, parsed.data);
  },
  result(payload: unknown): void {
    const parsed = FlaWorkerResultSchema.safeParse(payload);
    if (parsed.success) ipcRenderer.send(IPC_CHANNELS.FLA_WORKER_RESULT, parsed.data);
  },
  error(payload: unknown): void {
    const parsed = FlaWorkerErrorSchema.safeParse(payload);
    if (parsed.success) ipcRenderer.send(IPC_CHANNELS.FLA_WORKER_ERROR, parsed.data);
  },
};

contextBridge.exposeInMainWorld('pandaStageFlaParser', Object.freeze(api));
