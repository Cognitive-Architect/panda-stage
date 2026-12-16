import { contextBridge } from 'electron';
import { ProjectSchema } from '../domain';
import {
  ExportFrameFailedSchema,
  ExportFrameTransportReadySchema,
  ExportCancelRenderRequestSchema,
  ExportLoadProbeRequestSchema,
  HiddenExportLoadFormalRequestSchema,
  ExportFormalLoadedSchema,
  ExportProbeLoadedSchema,
  ExportRenderFrameRequestSchema,
  type ExportFormalLoaded,
  type ExportFrameFailed,
  type ExportFrameTransportReady,
  type ExportProbeLoaded,
  type ExportLoadProbeRequest,
  type HiddenExportLoadFormalRequest,
  type ExportRenderFrameRequest,
  type ExportCancelRenderRequest,
} from '../shared/export-types';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { hiddenInvoke } from '../shared/ipc/invoke/hidden';
import { invokeContract, sendValidated, subscribeStrict } from './invoke';

const hiddenReady = invokeContract(hiddenInvoke.ready);

const hiddenApi = Object.freeze({
  ready: () => hiddenReady({ role: 'hidden-renderer', loadedAtMs: Date.now() }),
  onLoadProbe: (callback: (request: ExportLoadProbeRequest) => void) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_LOAD_PROBE,
      (payload) => ExportLoadProbeRequestSchema.parse(payload),
      callback,
    ),
  onLoadFormal: (callback: (request: HiddenExportLoadFormalRequest) => void) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_LOAD_FORMAL,
      (payload) => {
        const parsed = HiddenExportLoadFormalRequestSchema.parse(payload);
        return {
          ...parsed,
          project: ProjectSchema.parse(parsed.project),
        } as HiddenExportLoadFormalRequest;
      },
      callback,
    ),
  probeLoaded: (rawPayload: ExportProbeLoaded) => {
    sendValidated(IPC_CHANNELS.EXPORT_PROBE_LOADED, ExportProbeLoadedSchema, rawPayload);
  },
  formalLoaded: (rawPayload: ExportFormalLoaded) => {
    sendValidated(IPC_CHANNELS.EXPORT_FORMAL_LOADED, ExportFormalLoadedSchema, rawPayload);
  },
  onRenderFrame: (callback: (request: ExportRenderFrameRequest) => void) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_RENDER_FRAME,
      (payload) => ExportRenderFrameRequestSchema.parse(payload),
      callback,
    ),
  onCancelExport: (
    callback: (request: ExportCancelRenderRequest) => void,
  ) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_CANCEL_RENDER,
      (payload) => ExportCancelRenderRequestSchema.parse(payload),
      callback,
    ),
  frameReady: (rawPayload: ExportFrameTransportReady) => {
    sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportFrameTransportReadySchema, rawPayload);
  },
  frameFailed: (rawPayload: ExportFrameFailed) => {
    sendValidated(IPC_CHANNELS.EXPORT_FRAME_FAILED, ExportFrameFailedSchema, rawPayload);
  },
});

contextBridge.exposeInMainWorld('pandaStageHidden', hiddenApi);
