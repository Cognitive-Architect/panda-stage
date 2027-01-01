import { contextBridge } from 'electron';
import { ProjectSchema } from '../domain/models/project';
import { ProjectSnapshotValidatorCache } from './project-snapshot-cache';
import {
  ExportEncodeAacRequestSchema,
  ExportEncodeAacResultSchema,
  ExportEncodeVideoBatchRequestSchema,
  ExportEncodeVideoBatchResultSchema,
  ExportEncodePngBatchRequestSchema,
  PngOffsetRequestSchema, type PngBatchMessage,
  ExportEncodePngBatchResultSchema,
  ExportFrameFailedSchema,
  ExportFrameCaptureBytesSchema,
  ExportRgbPartSchema,
  ExportCancelRenderRequestSchema,
  ExportLoadProbeRequestSchema,
  HiddenExportLoadFormalRequestSchema,
  ExportFormalLoadedSchema,
  ExportProbeLoadedSchema,
  ExportRenderFrameRequestSchema,
  type ExportEncodeAacRequest,
  type ExportEncodeAacResult,
  type ExportEncodeVideoBatchRequest,
  type ExportEncodeVideoBatchResult,
  type ExportEncodePngBatchRequest,
  type ExportEncodePngBatchResult,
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
import { planRgbStripPartitions } from '../shared/export-rgb-strips';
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
const projectSnapshotCache = new ProjectSnapshotValidatorCache((raw) => ProjectSchema.parse(raw));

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
          project: projectSnapshotCache.parse(parsed.project),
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
    if ('rgbOffset' in rawPayload) throw new Error('Only the preload can split an export frame.');
    if ('rgbaCanvas' in rawPayload) {
      const { rgbaCanvas, rgb24, ...frame } = rawPayload;
      if ('rgbaBytes' in frame || 'rgbBytes' in frame || !(rgbaCanvas instanceof HTMLCanvasElement) ||
          (rgb24 && (frame.width % 2 || frame.height % 2)) || rgbaCanvas.width !== frame.width ||
          rgbaCanvas.height !== frame.height || frame.width * frame.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES) {
        throw new Error('Invalid export canvas frame.');
      }
      // A smaller frame can be exactly the size of one old strip.
      if (rgb24 && packedRgb.length * (packedRgb[0]?.byteLength ?? 0) > frame.width * frame.height * 3) {
        packedRgb = [];
      }
      const started = performance.now();
      const context = rgbaCanvas.getContext('2d');
      if (!context) throw new Error('Cannot read the composed video frame.');
      if (rgb24 && !readingNative && typeof VideoFrame !== 'undefined') {
        readingNative = true;
        return readNativePixels(rgbaCanvas).then(native => {
          readingNative = false;
          // Each buffer travels on its own. Validate all alpha values while packing
          // before sending the first strip, even when only the last pixel needs fallback.
          const partition = native ? planRgbStripPartitions(frame.width, frame.height) : [];
          const canSplit = partition.length >= 2;
          // After transparency, keep using the whole buffer until an opaque frame
          // succeeds, instead of switching allocations twice on every fallback.
          if (native && canSplit && packedRgb[0]?.byteLength !== frame.width * frame.height * 3) {
            const strips: Uint8Array[] = [];
            for (const part of partition) {
              const bytes = packCanvasRgb(
                native.pixels.subarray(part.rgbaOffset, part.rgbaOffset + part.rgbaByteLength),
                native.format,
                strips.length,
              );
              if (!bytes) break;
              strips.push(bytes);
            }
            if (strips.length === partition.length) {
              const readbackMs = performance.now() - started;
              for (const [index, rgbBytes] of strips.entries()) {
                sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportRgbPartSchema, {
                  ...frame, rgbOffset: partition[index]!.rgbOffset, rgbBytes,
                  ...(frame.captureTiming && { captureTiming: { ...frame.captureTiming, rgbReadbackAndPackMs: readbackMs } }),
                });
              }
              return readbackMs;
            }
            native = undefined;
          }
          const bytes = native && packCanvasRgb(native.pixels, native.format);
          if (canSplit && bytes) packedRgb = [];
          const rgbBytes = bytes ?? packCanvasRgb(context.getImageData(0, 0, frame.width, frame.height).data);
          const readbackMs = performance.now() - started;
          sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportFrameCaptureBytesSchema, { ...frame, rgbBytes,
            ...(frame.captureTiming && { captureTiming: { ...frame.captureTiming, rgbReadbackAndPackMs: readbackMs } }) });
          return readbackMs;
        });
      }
      const pixels = context.getImageData(0, 0, frame.width, frame.height).data;
      const readbackMs = performance.now() - started;
      const packedAt = performance.now();
      const bytes = rgb24 ? { rgbBytes: packCanvasRgb(pixels) } :
        { rgbaBytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength) };
      sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportFrameCaptureBytesSchema, {
        ...frame, ...bytes,
        ...(frame.captureTiming && { captureTiming: { ...frame.captureTiming, pixelReadbackMs: readbackMs,
          ...(rgb24 && { rgbPackMs: performance.now() - packedAt }) } }),
      });
      return readbackMs;
    }
    sendValidated(IPC_CHANNELS.EXPORT_FRAME_READY, ExportFrameCaptureBytesSchema, rawPayload);
  },
  frameFailed: (rawPayload: ExportFrameFailed) => {
    sendValidated(IPC_CHANNELS.EXPORT_FRAME_FAILED, ExportFrameFailedSchema, rawPayload);
  },
  onEncodeAac: (callback: (request: ExportEncodeAacRequest) => void) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_ENCODE_AAC,
      (payload) => ExportEncodeAacRequestSchema.parse(payload),
      callback,
    ),
  aacEncoded: (rawPayload: ExportEncodeAacResult) => {
    sendValidated(IPC_CHANNELS.EXPORT_ENCODE_AAC_RESULT, ExportEncodeAacResultSchema, rawPayload);
  },
  onEncodeVideoBatch: (callback: (request: ExportEncodeVideoBatchRequest) => void) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_ENCODE_VIDEO_BATCH,
      (payload) => {
        const parsed = ExportEncodeVideoBatchRequestSchema.parse(payload);
        return {
          ...parsed,
          ...(parsed.project !== undefined ? { project: projectSnapshotCache.parse(parsed.project) } : {}),
        } as ExportEncodeVideoBatchRequest;
      },
      callback,
    ),
  videoSegment: invokeContract(hiddenInvoke.videoSegment),
  videoBatchEncoded: (rawPayload: ExportEncodeVideoBatchResult) => {
    sendValidated(
      IPC_CHANNELS.EXPORT_ENCODE_VIDEO_BATCH_RESULT,
      ExportEncodeVideoBatchResultSchema,
      rawPayload,
    );
  },
  onEncodePngBatch: (callback: (request: PngBatchMessage) => void) =>
    subscribeStrict(
      IPC_CHANNELS.EXPORT_ENCODE_PNG_BATCH,
      (payload) => {
        if (payload && typeof payload === 'object' && 'previousRequestId' in payload)
          return PngOffsetRequestSchema.parse(payload, { jitless: true });
        const parsed = ExportEncodePngBatchRequestSchema.parse(payload);
        return {
          ...parsed,
          project: projectSnapshotCache.parse(parsed.project),
        } as ExportEncodePngBatchRequest;
      },
      callback,
    ),
  pngBatchEncoded: (rawPayload: ExportEncodePngBatchResult) => {
    sendValidated(
      IPC_CHANNELS.EXPORT_ENCODE_PNG_BATCH_RESULT,
      ExportEncodePngBatchResultSchema,
      rawPayload,
    );
  },
});

// The preload has Node typings. Capture a native snapshot without changing
// the canvas or asking Chromium to convert a BGRA surface to RGBA first.
declare const VideoFrame: new (canvas: FrameCanvas, init: { timestamp: number }) => {
  readonly format: string | null;
  copyTo(target: Uint8Array): Promise<unknown>;
  close(): void;
};
let nativePixels: Uint8Array | undefined;
let readingNative = false;

async function readNativePixels(canvas: FrameCanvas) {
  try {
    const frame = new VideoFrame(canvas, { timestamp: 0 });
    try {
      if (frame.format !== 'BGRA' && frame.format !== 'RGBA') return;
      const size = canvas.width * canvas.height * 4;
      if (nativePixels?.length !== size) nativePixels = new Uint8Array(size);
      const pixels = nativePixels;
      await frame.copyTo(pixels);
      return { pixels, format: frame.format } as const;
    } finally {
      frame.close();
    }
  } catch {
    // A device or format failure only affects this capture.
    return;
  }
}

// ipcRenderer.send serializes synchronously. Reuse the packed output on the next request.
let packedRgb: Uint32Array[] = [];
function packCanvasRgb(pixels: Uint8ClampedArray | Uint8Array, nativeFormat?: 'BGRA' | 'RGBA', index = 0) {
  const words = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
  const length = words.length / 4 * 3;
  if (index === 0 && packedRgb[0]?.length !== length) packedRgb = [];
  const existing = packedRgb[index];
  const rgb = existing && existing.length === length ? existing : (packedRgb[index] = new Uint32Array(length));
  if (nativeFormat === 'BGRA') {
    // Little-endian BGRA pixels a..d become three RGB24 words in memory:
    // Ra Ga Ba Rb | Gb Bb Rc Gc | Bc Rd Gd Bd. Pack directly without four intermediate swaps.
    for (let i = 0, j = 0; i < words.length; i += 4, j += 3) {
      const a = words[i]!, b = words[i + 1]!, c = words[i + 2]!, d = words[i + 3]!;
      if (((a & b & c & d) >>> 24) !== 255) return;
      rgb[j] = ((a >>> 16) & 255) | (a & 0xff00) | ((a << 16) & 0xff0000) | ((b << 8) & 0xff000000);
      rgb[j + 1] = ((b >>> 8) & 255) | ((b << 8) & 0xff00) | (c & 0xff0000) | ((c << 16) & 0xff000000);
      rgb[j + 2] = (c & 255) | ((d >>> 8) & 0xff00) | ((d << 8) & 0xff0000) | (d << 24);
    }
  } else {
    for (let i = 0, j = 0; i < words.length; i += 4, j += 3) {
      const a = words[i]!, b = words[i + 1]!, c = words[i + 2]!, d = words[i + 3]!;
      if (nativeFormat && ((a & b & c & d) >>> 24) !== 255) return;
      rgb[j] = (a & 0xffffff) | (b << 24);
      rgb[j + 1] = ((b >>> 8) & 0xffff) | (c << 16);
      rgb[j + 2] = ((c >>> 16) & 0xff) | (d << 8);
    }
  }
  return new Uint8Array(rgb.buffer);
}

contextBridge.exposeInMainWorld('pandaStageHidden', hiddenApi);
