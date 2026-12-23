import { type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { flaInvoke } from '../../shared/ipc/invoke/fla';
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
      request = flaInvoke.partPreview.request.parse(rawRequest);
    } catch {
      return flaInvoke.partPreview.response.parse({
        ok: false,
        status: 'ERROR',
        error: { code: 'INVALID_REQUEST', message: 'Invalid F1-02 part preview request' },
      });
    }
    return flaInvoke.partPreview.response.parse(await dependencies.service.preview(request));
  };

  const cancel = (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    let request;
    try {
      request = flaInvoke.partPreviewCancel.request.parse(rawRequest);
    } catch {
      return flaInvoke.partPreviewCancel.response.parse({ accepted: false });
    }
    return flaInvoke.partPreviewCancel.response.parse(dependencies.service.cancel(request));
  };

  const refetch = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    let request;
    try {
      request = flaInvoke.partRefetch.request.parse(rawRequest);
    } catch {
      return flaInvoke.partRefetch.response.parse({
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Invalid FLA part refetch request' },
      });
    }
    return flaInvoke.partRefetch.response.parse(await dependencies.service.refetchPart(request));
  };

  ipc.handle(flaInvoke.partPreview, preview);
  ipc.handle(flaInvoke.partPreviewCancel, cancel);
  ipc.handle(flaInvoke.partRefetch, refetch);

  return () => {
    ipc.dispose();
  };
}
