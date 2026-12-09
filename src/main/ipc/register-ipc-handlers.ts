import {
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import type {
  ExportCancelResponse,
  ExportFrameFailed,
  ExportFrameReady,
  ExportStartResponse,
  ExportProbeLoaded,
  ExportFormalLoaded,
  ExportStartFormalRequest,
  FullProbeExportRequest,
} from '../../shared/export-types';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { appInvoke } from '../../shared/ipc/invoke/app';
import { exportInvoke } from '../../shared/ipc/invoke/export';
import { hiddenInvoke } from '../../shared/ipc/invoke/hidden';
import { createIpcRegistrar } from './registration';
import { assertChannelTrustedSender } from './trusted-sender';

interface IpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  getHiddenWindow: () => BrowserWindow | null;
  markHiddenReady: (senderId: number) => void;
  markProbeLoaded: (senderId: number, payload: ExportProbeLoaded) => void;
  markFormalLoaded?: (senderId: number, payload: ExportFormalLoaded) => void;
  markFrameReady: (senderId: number, payload: ExportFrameReady) => void;
  markFrameFailed: (senderId: number, payload: ExportFrameFailed) => void;
  startFullProbe: (request: FullProbeExportRequest) => ExportStartResponse;
  startFormalExport?: (
    request: ExportStartFormalRequest,
  ) => Promise<ExportStartResponse>;
  cancelExport: (jobId: string) => ExportCancelResponse;
  revealExportOutput?: (jobId: string) => Promise<boolean>;
}

export function registerIpcHandlers(
  dependencies: IpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const requireMainSender = (event: IpcMainInvokeEvent | IpcMainEvent, channel: string) =>
    assertChannelTrustedSender(event, dependencies.getMainWindow(), channel);

  const onProbeLoaded = (event: IpcMainEvent, payload: ExportProbeLoaded) => {
    assertChannelTrustedSender(
      event,
      dependencies.getHiddenWindow(),
      IPC_CHANNELS.EXPORT_PROBE_LOADED,
    );
    dependencies.markProbeLoaded(event.sender.id, payload);
  };
  const onFormalLoaded = (event: IpcMainEvent, payload: ExportFormalLoaded) => {
    assertChannelTrustedSender(
      event,
      dependencies.getHiddenWindow(),
      IPC_CHANNELS.EXPORT_FORMAL_LOADED,
    );
    if (!dependencies.markFormalLoaded) {
      throw new Error('Formal export is unavailable in this window.');
    }
    dependencies.markFormalLoaded(event.sender.id, payload);
  };
  const onFrameReady = (event: IpcMainEvent, payload: ExportFrameReady) => {
    assertChannelTrustedSender(
      event,
      dependencies.getHiddenWindow(),
      IPC_CHANNELS.EXPORT_FRAME_READY,
    );
    dependencies.markFrameReady(event.sender.id, payload);
  };
  const onFrameFailed = (event: IpcMainEvent, payload: ExportFrameFailed) => {
    assertChannelTrustedSender(
      event,
      dependencies.getHiddenWindow(),
      IPC_CHANNELS.EXPORT_FRAME_FAILED,
    );
    dependencies.markFrameFailed(event.sender.id, payload);
  };

  ipc.handle(appInvoke.ping, (event, rawRequest: unknown) => {
    requireMainSender(event, appInvoke.ping.channel);
    appInvoke.ping.request.parse(rawRequest);

    return appInvoke.ping.response.parse({
      message: 'pong',
      receivedAtMs: Date.now(),
    });
  });

  ipc.handle(hiddenInvoke.ready, (event, rawRequest: unknown) => {
    assertChannelTrustedSender(
      event,
      dependencies.getHiddenWindow(),
      hiddenInvoke.ready.channel,
    );
    const request = hiddenInvoke.ready.request.parse(rawRequest);
    dependencies.markHiddenReady(event.sender.id);

    return hiddenInvoke.ready.response.parse({
      acknowledged: true,
      role: request.role,
    });
  });

  ipc.handle(exportInvoke.startProbe, (event, rawRequest: unknown) => {
    requireMainSender(event, exportInvoke.startProbe.channel);
    const request = exportInvoke.startProbe.request.parse(rawRequest);
    return exportInvoke.startProbe.response.parse(
      dependencies.startFullProbe(request),
    );
  });

  ipc.handle(exportInvoke.cancelJob, (event, rawRequest: unknown) => {
    requireMainSender(event, exportInvoke.cancelJob.channel);
    const request = exportInvoke.cancelJob.request.parse(rawRequest);
    return exportInvoke.cancelJob.response.parse(
      dependencies.cancelExport(request.jobId),
    );
  });

  ipc.handle(exportInvoke.startFormal, async (event, rawRequest: unknown) => {
    requireMainSender(event, exportInvoke.startFormal.channel);
    const request = exportInvoke.startFormal.request.parse(rawRequest);
    if (!dependencies.startFormalExport) {
      throw new Error('Formal export is unavailable in this window.');
    }
    return exportInvoke.startFormal.response.parse(
      await dependencies.startFormalExport(request),
    );
  });

  ipc.handle(exportInvoke.revealOutput, async (event, rawRequest: unknown) => {
    requireMainSender(event, exportInvoke.revealOutput.channel);
    const request = exportInvoke.revealOutput.request.parse(rawRequest);
    return exportInvoke.revealOutput.response.parse({
      opened: dependencies.revealExportOutput
        ? await dependencies.revealExportOutput(request.jobId)
        : false,
    });
  });

  ipc.on(IPC_CHANNELS.EXPORT_PROBE_LOADED, onProbeLoaded);
  ipc.on(IPC_CHANNELS.EXPORT_FORMAL_LOADED, onFormalLoaded);
  ipc.on(IPC_CHANNELS.EXPORT_FRAME_READY, onFrameReady);
  ipc.on(IPC_CHANNELS.EXPORT_FRAME_FAILED, onFrameFailed);

  return () => {
    ipc.dispose();
  };
}
