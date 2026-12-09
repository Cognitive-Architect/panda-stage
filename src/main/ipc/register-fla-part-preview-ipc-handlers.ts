import { type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  FlaPartPreviewCancelRequestSchema,
  FlaPartPreviewCancelResponseSchema,
  FlaPartPreviewRequestSchema,
  FlaPartPreviewResponseSchema,
} from '../../shared/fla-part-preview-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import type { FlaPartPreviewService } from '../services/FlaPartPreviewService';
import { fixedSenderGuard } from './trusted-sender';
import { createIpcRegistrar } from './registration';


const requireTrustedSender = fixedSenderGuard('Untrusted FLA part preview IPC sender');
export interface FlaPartPreviewIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  service: FlaPartPreviewService;
}

export function registerFlaPartPreviewIpcHandlers(
  dependencies: FlaPartPreviewIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const preview = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    let request;
    try {
      request = FlaPartPreviewRequestSchema.parse(rawRequest);
    } catch {
      return FlaPartPreviewResponseSchema.parse({
        ok: false,
        status: 'ERROR',
        error: { code: 'INVALID_REQUEST', message: 'Invalid F1-02 part preview request' },
      });
    }
    return FlaPartPreviewResponseSchema.parse(await dependencies.service.preview(request));
  };

  const cancel = (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    let request;
    try {
      request = FlaPartPreviewCancelRequestSchema.parse(rawRequest);
    } catch {
      return FlaPartPreviewCancelResponseSchema.parse({ accepted: false });
    }
    return FlaPartPreviewCancelResponseSchema.parse(dependencies.service.cancel(request));
  };

  ipc.handle(IPC_CHANNELS.FLA_PART_PREVIEW, preview);
  ipc.handle(IPC_CHANNELS.FLA_PART_PREVIEW_CANCEL, cancel);

  return () => {
    ipc.dispose();
  };
}
