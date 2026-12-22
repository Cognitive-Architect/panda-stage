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
  MAX_RAW_EXPORT_FRAME_BYTES,
  type ExportFrameCapture,
  type ExportProbeLoaded,
  type ExportLoadProbeRequest,
  type HiddenExportLoadFormalRequest,
  type ExportRenderFrameRequest,
  type ExportCancelRenderRequest,
} from '../shared/export-types';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { hiddenInvoke } from '../shared/ipc/invoke/hidden';
import { invokeContract, sendValidated, subscribeStrict } from './invoke';

// The preload build has Node typings, so describe just the canvas operations used here.
interface FrameCanvas {
  readonly width: number;
  readonly height: number;
  getContext(kind: '2d'): {
    getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
  } | null;
}
declare const HTMLCanvasElement: { new(): FrameCanvas };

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
  frameReady: (rawPayload: ExportFrameCapture<FrameCanvas>) => {
    if ('rgbaCanvas' in rawPayload) {
      const { rgbaCanvas, ...frame } = rawPayload;
      if ('rgbaBytes' in frame || !(rgbaCanvas instanceof HTMLCanvasElement) || rgbaCanvas.width !== frame.width ||
          rgbaCanvas.height !== frame.height || frame.width * frame.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES) {
        throw new Error('Invalid export canvas frame.');
      }
      const started = performance.now();
      const context = rgbaCanvas.getContext('2d');
      if (!context) throw new Error('Cannot read the composed video frame.');
      const pixels = context.getImageData(0, 0, frame.width, frame.height).data;
      const readbackMs = performance.now() - started;
      sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportFrameTransportReadySchema, {
        ...frame, rgbaBytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      });
      return readbackMs;
    }
    sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportFrameTransportReadySchema, rawPayload);
  },
  frameFailed: (rawPayload: ExportFrameFailed) => {
    sendValidated(IPC_CHANNELS.EXPORT_FRAME_FAILED, ExportFrameFailedSchema, rawPayload);
  },
});

contextBridge.exposeInMainWorld('pandaStageHidden', hiddenApi);
