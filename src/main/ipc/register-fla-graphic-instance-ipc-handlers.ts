import { type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  FlaGraphicInstanceCommitRequestSchema,
  FlaGraphicInstanceCommitResponseSchema,
} from '../../shared/fla-graphic-instance-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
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
      request = FlaGraphicInstanceCommitRequestSchema.parse(rawRequest);
    } catch {
      return FlaGraphicInstanceCommitResponseSchema.parse({
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Invalid FLA Graphic instance import request.',
          projectRoot: '(unknown project)',
        },
      });
    }
    return FlaGraphicInstanceCommitResponseSchema.parse(await dependencies.service.commit(request));
  };

  ipc.handle(IPC_CHANNELS.FLA_GRAPHIC_INSTANCE_COMMIT, commit);
  return ipc.dispose;
}
