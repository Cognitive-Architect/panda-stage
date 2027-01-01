import {
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import type {
  ExportCancelResponse,
  ExportEncodeAacResult,
  ExportEncodeVideoBatchResult,
  ExportVideoSegmentDelivery,
  ExportEncodePngBatchResult,
  ExportFrameFailed,
  ExportFrameTransportReady,
  ExportStartResponse,
  ExportProbeLoaded,
  ExportFormalLoaded,
  ExportStartFormalRequest,
} from '../../shared/export-types';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { appInvoke } from '../../shared/ipc/invoke/app';
import { exportInvoke } from '../../shared/ipc/invoke/export';
import { hiddenInvoke } from '../../shared/ipc/invoke/hidden';
import { createIpcRegistrar } from './registration';
import { assertChannelTrustedSender } from './trusted-sender';

interface IpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  getHiddenWindow: (senderId: number) => BrowserWindow | null;
  markHiddenReady: (senderId: number) => void;
  markProbeLoaded: (senderId: number, payload: ExportProbeLoaded) => void;
  markFormalLoaded?: (senderId: number, payload: ExportFormalLoaded) => void;
  markFrameReady: (senderId: number, payload: ExportFrameTransportReady) => void;
  markFrameFailed: (senderId: number, payload: ExportFrameFailed) => void;
  markAacEncoded?: (senderId: number, payload: ExportEncodeAacResult) => void;
  acceptVideoSegment?: (senderId: number, payload: ExportVideoSegmentDelivery) => Promise<boolean>;
  markVideoBatchEncoded?: (senderId: number, payload: ExportEncodeVideoBatchResult) => void;
  markPngBatchEncoded?: (senderId: number, payload: ExportEncodePngBatchResult) => void;
  startFormalExport?: (
    request: ExportStartFormalRequest,
  ) => Promise<ExportStartResponse>;
  cancelExport: (jobId: string) => ExportCancelResponse;
  revealExportOutput?: (jobId: string, openFile?: true, openRecovery?: true) => Promise<boolean>;
}

export function registerIpcHandlers(
  dependencies: IpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const requireMainSender = (event: IpcMainInvokeEvent | IpcMainEvent, channel: string) =>
    assertChannelTrustedSender(event, dependencies.getMainWindow(), channel);

  // A helper can be retired after it sends a frame but before Main handles it.
  // One-way notifications have no caller to receive a rejection. Drop the
  // message on a failed sender check, without hiding errors in live handlers.
  const acceptHiddenNotification = (event: IpcMainEvent, channel: string) => {
    const target = dependencies.getHiddenWindow(event.sender.id);
    try {
      assertChannelTrustedSender(event, target, channel);
      return true;
    } catch {
      return false;
    }
  };

  const onProbeLoaded = (event: IpcMainEvent, payload: ExportProbeLoaded) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_PROBE_LOADED)) return;
    dependencies.markProbeLoaded(event.sender.id, payload);
  };
  const onFormalLoaded = (event: IpcMainEvent, payload: ExportFormalLoaded) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_FORMAL_LOADED)) return;
    if (!dependencies.markFormalLoaded) {
      throw new Error('Formal export is unavailable in this window.');
    }
    dependencies.markFormalLoaded(event.sender.id, payload);
  };
  const onFrameReady = (event: IpcMainEvent, payload: ExportFrameTransportReady) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_FRAME_READY)) return;
    dependencies.markFrameReady(event.sender.id, payload);
  };
  const onFrameFailed = (event: IpcMainEvent, payload: ExportFrameFailed) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_FRAME_FAILED)) return;
    dependencies.markFrameFailed(event.sender.id, payload);
  };
  const onAacEncoded = (event: IpcMainEvent, payload: ExportEncodeAacResult) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_ENCODE_AAC_RESULT)) return;
    dependencies.markAacEncoded?.(event.sender.id, payload);
  };
  const onVideoBatchEncoded = (event: IpcMainEvent, payload: ExportEncodeVideoBatchResult) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_ENCODE_VIDEO_BATCH_RESULT)) return;
    dependencies.markVideoBatchEncoded?.(event.sender.id, payload);
  };
  const onPngBatchEncoded = (event: IpcMainEvent, payload: ExportEncodePngBatchResult) => {
    if (!acceptHiddenNotification(event, IPC_CHANNELS.EXPORT_ENCODE_PNG_BATCH_RESULT)) return;
    dependencies.markPngBatchEncoded?.(event.sender.id, payload);
  };

  ipc.handle(appInvoke.ping, (event, rawRequest: unknown) => {
    requireMainSender(event, appInvoke.ping.channel);
    appInvoke.ping.request.parse(rawRequest);

    return appInvoke.ping.response.parse({
      message: 'pong',
      receivedAtMs: Date.now(),
    });
  });

  ipc.handle(hiddenInvoke.videoSegment, async (event, raw: unknown) => {
    const senderId = event.sender.id;
    assertChannelTrustedSender(event, dependencies.getHiddenWindow(senderId), hiddenInvoke.videoSegment.channel);
    const payload = hiddenInvoke.videoSegment.request.parse(raw);
    return hiddenInvoke.videoSegment.response.parse(await dependencies.acceptVideoSegment?.(senderId, payload) ?? false);
  });

  ipc.handle(hiddenInvoke.ready, (event, rawRequest: unknown) => {
    assertChannelTrustedSender(
      event,
      dependencies.getHiddenWindow(event.sender.id),
      hiddenInvoke.ready.channel,
    );
    const request = hiddenInvoke.ready.request.parse(rawRequest);
    dependencies.markHiddenReady(event.sender.id);

    return hiddenInvoke.ready.response.parse({
      acknowledged: true,
      role: request.role,
    });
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
        ? await dependencies.revealExportOutput(request.jobId, request.openFile, request.openRecovery)
        : false,
    });
  });

  ipc.on(IPC_CHANNELS.EXPORT_PROBE_LOADED, onProbeLoaded);
  ipc.on(IPC_CHANNELS.EXPORT_FORMAL_LOADED, onFormalLoaded);
  ipc.on(IPC_CHANNELS.EXPORT_FRAME_READY, onFrameReady);
  ipc.on(IPC_CHANNELS.EXPORT_FRAME_FAILED, onFrameFailed);
  ipc.on(IPC_CHANNELS.EXPORT_ENCODE_AAC_RESULT, onAacEncoded);
  ipc.on(IPC_CHANNELS.EXPORT_ENCODE_VIDEO_BATCH_RESULT, onVideoBatchEncoded);
  ipc.on(IPC_CHANNELS.EXPORT_ENCODE_PNG_BATCH_RESULT, onPngBatchEncoded);

  return () => {
    ipc.dispose();
  };
}
