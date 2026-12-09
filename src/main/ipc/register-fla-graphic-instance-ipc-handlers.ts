import { type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { flaInvoke } from '../../shared/ipc/invoke/fla';
import type { FlaGraphicInstanceCommitService } from '../services/FlaGraphicInstanceCommitService';
import { fixedSenderGuard } from './trusted-sender';
import { createIpcRegistrar } from './registration';

const requireTrustedSender = fixedSenderGuard('Untrusted FLA Graphic instance IPC sender');

export interface FlaGraphicInstanceIpcDependencies {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly service: FlaGraphicInstanceCommitService;
}

export function registerFlaGraphicInstanceIpcHandlers(
  dependencies: FlaGraphicInstanceIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const commit = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    let request;
    try {
      request = flaInvoke.commitGraphicInstance.request.parse(rawRequest);
    } catch {
      return flaInvoke.commitGraphicInstance.response.parse({
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Invalid FLA Graphic instance import request.',
          projectRoot: '(unknown project)',
        },
      });
    }
    return flaInvoke.commitGraphicInstance.response.parse(await dependencies.service.commit(request));
  };

  ipc.handle(flaInvoke.commitGraphicInstance, commit);
  return ipc.dispose;
}
