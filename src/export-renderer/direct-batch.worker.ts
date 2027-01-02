import { encoderFailure, openVideoEncoder } from './encoder-track-policy';
import type { CameraView, Project, Shot } from '../domain';
import { createMotionRaster, MOTION_RASTER_BYTES } from './motion-raster';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { prepareShotCamera } from '../domain/shot-camera';
import { resolveExportFrameAuthoringTime } from '../domain/timeline/frame-grid';
import { resolveCompositionDialogues } from '../domain/composition-playback';
import {
  resolveCharacterPropOcclusionSplits,
  type CharacterPropOcclusionSplit,
} from '../domain/selectors/propOcclusionSplit';
import type { ExportRenderSettings } from '../shared/export-output-profile';
import { applyPngOffsets } from '../shared/export-png-offsets';
import type {
  PngOffsetRequest,
  ExportEncodePngBatchRequest,
  ExportEncodeVideoBatchRequest,
  ExportEncodedVideoBatchSegment,
  ExportVideoBatchSegmentSpec,
} from '../shared/export-types';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../shared/export-types';
import { canExpandAvccWithPSkip, expandAvccGopWithPSkip } from '../shared/h264-pskip';
import {
  buildDialogueSubtitleCues,
  resolveActiveSubtitleCaptions,
  type ActiveSubtitleCaption,
} from '../shared/preview/dialogue-subtitle';
import {
  DEFAULT_SUBTITLE_STYLE,
  layoutSubtitleText,
  subtitleStyleOrDefault,
} from '../shared/preview/subtitle-layout';
import { computeDirectViewport, type DirectExportViewport } from '../shared/stage/direct-export-viewport';
import { STAGE_CAPTION_SAFE_AREA } from '../shared/stage/layout';
import {
  buildStageRenderModel,
  type StageAssetUrlMap,
  type StageRenderModel,
} from '../shared/stage/render-model';
import { canDirectPaintModel, resolveDirectMasks } from '../renderer/stage/direct-painter/canDirectPaint';
import { DirectStagePainter } from '../renderer/stage/direct-painter/DirectStagePainter';
import { buildDirectFrameSignature } from '../renderer/stage/direct-painter/frameSignature';
import { evaluateFormalExportFrame } from './evaluateExportShotAtTime';

// Keep the worker message contract local. Importing it in a DOM test must
// not change the types of Window event listeners in the entire application.
const workerScope = self as unknown as {
  onmessage: (event: MessageEvent<DirectBatchWorkerInMessage>) => void;
  postMessage(message: DirectBatchWorkerOutMessage, transfer?: Transferable[]): void;
};

type AvcVideoEncoderConfig = VideoEncoderConfig & {
  avc?: { format: 'avc' | 'annexb' };
};

export interface DirectBatchWorkerEncoderConfig {
  readonly codec: string;
  readonly hardwareAcceleration: 'prefer-hardware' | 'no-preference' | 'prefer-software';
  readonly hardwareAccelerated: boolean;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrateKbps: number;
}

export interface DirectBatchWorkerInitMessage {
  readonly type: 'init';
  readonly jobId: string;
  readonly requestId?: string;
  readonly project: Project;
  readonly cameraMode: ExportEncodeVideoBatchRequest['cameraMode'];
  readonly renderSettings: ExportRenderSettings;
  readonly dialogueSilence?: ExportEncodeVideoBatchRequest['dialogueSilence'];
  readonly solidClear?: boolean;
  readonly retainIds?: readonly string[];
  readonly media: ReadonlyArray<{
    readonly assetId: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }>;
  readonly encoderConfig: DirectBatchWorkerEncoderConfig | null;
}

export interface DirectBatchWorkerEncodeSegmentMessage {
  readonly type: 'encode-segment';
  readonly jobId: string;
  readonly segment: ExportVideoBatchSegmentSpec;
}

export interface DirectBatchWorkerEncodePngChunkMessage {
  readonly type: 'encode-png-chunk';
  readonly jobId: string;
  readonly chunkId: number;
  readonly width: number;
  readonly height: number;
  readonly frames: ExportEncodePngBatchRequest['frames'];
}

export interface DirectBatchWorkerEncodePngContinuationMessage extends PngOffsetRequest {
  readonly type: 'encode-png-continuation';
  readonly chunkId: number;
  readonly width: number;
  readonly height: number;
}

export interface DirectBatchWorkerCancelMessage {
  readonly type: 'cancel';
  readonly jobId: string;
}

export type DirectBatchWorkerInMessage =
  | DirectBatchWorkerInitMessage
  | DirectBatchWorkerEncodeSegmentMessage
  | DirectBatchWorkerEncodePngChunkMessage
  | DirectBatchWorkerEncodePngContinuationMessage
  | DirectBatchWorkerCancelMessage;

export type DirectBatchWorkerOutMessage =
  | { readonly type: 'ready'; readonly jobId: string }
  | {
      readonly type: 'segment-done';
      readonly jobId: string;
      readonly segmentIndex: number;
      readonly avcC: Uint8Array<ArrayBuffer>;
      readonly hardwareAccelerated: boolean;
      readonly codec: string;
      readonly totalFrames: number;
      readonly uniqueFrames: number;
      readonly paintedFrames: number;
      readonly carried?: true;
      readonly discardedPass?: ExportEncodedVideoBatchSegment['discardedPass'];
      readonly paintMs: number;
      readonly encodeMs: number;
      readonly conversionMs: number;
      readonly backpressureMs: number;
      readonly flushMs: number;
      readonly encoderStarts: number;
      readonly pskipSupported?: boolean;
      readonly chunks: Uint8Array<ArrayBuffer>;
      readonly chunkSizes: number[];
      readonly chunkFlags: number[];
      readonly chunkRepeatCounts: number[];
    }
  | {
      readonly type: 'png-chunk-done';
      readonly jobId: string;
      readonly chunkId: number;
      readonly paintedFrames: number;
      readonly paintMs: number;
      readonly encodeMs: number;
      readonly frameIndices: number[];
      readonly frameUniqueMap: number[];
      readonly uniquePngs: Uint8Array<ArrayBuffer>;
      readonly uniquePngSizes: number[];
    }
  | {
      readonly type: 'segment-unsupported';
      readonly jobId: string;
      readonly segmentIndex: number;
      readonly fallbackReason: string;
      readonly error: string;
    }
  | {
      readonly type: 'segment-failed';
      readonly jobId: string;
      readonly segmentIndex: number;
      readonly fallbackReason?: string;
      readonly error: string;
    };

interface ShotDerivedCache {
  readonly captionShot: Shot;
  readonly cues: ReturnType<typeof buildDialogueSubtitleCues>;
  readonly cameraAt: ReturnType<typeof prepareShotCamera>;
  readonly authoringClock: boolean;
  readonly hasMaskTargets: boolean;
}

interface EvaluatedUniqueRun {
  readonly signature?: string;
  readonly occurrence: string;
  readonly model: StageRenderModel;
  readonly camera: CameraView | null;
  readonly captions: readonly ActiveSubtitleCaption[];
  readonly occlusionSplit: CharacterPropOcclusionSplit | null;
  repeatCount: number;
}

let activeJobId: string | null = null;
let cancelledJobId: string | null = null;
let currentProject: Project | null = null;
let pngRequestId: string | undefined;
let currentCameraMode: ExportEncodeVideoBatchRequest['cameraMode'] = 'static';
let currentDialogueSilence: ExportEncodeVideoBatchRequest['dialogueSilence'];
let currentSolidClear = false;
let currentEncoderConfig: DirectBatchWorkerEncoderConfig | null = null;
let currentAssetUrls: StageAssetUrlMap = {};
let currentViewport: DirectExportViewport | null = null;
const pskipCapabilityCache = new Map<string, boolean>();
const shotCache = new Map<string, ShotDerivedCache>();
const loadedFontKeys = new Set<string>();
const painter = new DirectStagePainter(true);
let surface: OffscreenCanvas | null = null;
let motionRaster: ReturnType<typeof createMotionRaster>;

function getShotCache(shot: Shot): ShotDerivedCache {
  let entry = shotCache.get(shot.id);
  if (entry) return entry;
  const project = currentProject!;
  const captionShot: Shot = { ...shot, dialogues: resolveCompositionDialogues(project, shot) };
  const cues = buildDialogueSubtitleCues(captionShot.dialogues);
  const cameraAt = prepareShotCamera(project, shot, currentCameraMode);
  const authoringClock = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid';
  const hasMaskTargets = shot.layers.some((layer) => Boolean(layer.maskTargets?.length));
  entry = { captionShot, cues, cameraAt, authoringClock, hasMaskTargets };
  shotCache.set(shot.id, entry);
  return entry;
}

async function ensureFontsLoaded(captions: readonly ActiveSubtitleCaption[]): Promise<void> {
  const fontSet = (self as unknown as { fonts?: FontFaceSet }).fonts;
  if (!fontSet || captions.length === 0) return;
  const pending: Promise<unknown>[] = [];
  for (const caption of captions) {
    if (!caption.text.trim()) continue;
    const style = subtitleStyleOrDefault(caption.style);
    const layout = layoutSubtitleText(caption.text, style, STAGE_CAPTION_SAFE_AREA);
    const fontFamily = style.fontFamily ?? DEFAULT_SUBTITLE_STYLE.fontFamily;
    const spec = `normal normal ${layout.fontSize}px ${fontFamily}`;
    const cacheKey = `${spec}\0${caption.text}`;
    if (!loadedFontKeys.has(cacheKey)) {
      loadedFontKeys.add(cacheKey);
      pending.push(fontSet.load(spec, caption.text).catch(() => undefined));
    }
  }
  if (pending.length > 0) await Promise.all(pending);
}

function ensureSurface(width: number, height: number): OffscreenCanvas {
  if (!surface || surface.width !== width || surface.height !== height) {
    surface = new OffscreenCanvas(width, height);
  }
  return surface;
}

function packChunks(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function waitEncoderBackpressure(encoder: VideoEncoder): Promise<void> {
  if (encoder.encodeQueueSize < 8) return;
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    encoder.addEventListener('dequeue', done, { once: true });
    setTimeout(done, 15);
  });
}

// A worker serializes passes. Keep only the configured codec and an owned
// description between flushes; never retain a previous pass's output arrays.
interface WorkerTrack {
  readonly encoder: VideoEncoder;
  active?: VideoEncoderInit;
  description?: Uint8Array<ArrayBuffer>;
  submitted: number;
  tail?: { occurrence: string; signature: string; frame: VideoFrame; segment: number };
  expiry?: ReturnType<typeof setTimeout>;
}
let track: WorkerTrack | undefined;

function retireTrack(): void {
  const old = track;
  if (!old) return;
  track = undefined;
  clearTimeout(old.expiry);
  old.active = undefined;
  old.tail?.frame.close();
  try { if (old.encoder.state !== 'closed') old.encoder.close(); } catch { /* already reclaimed */ }
}

function startTrack(config: VideoEncoderConfig): WorkerTrack {
  const instance: WorkerTrack = {
    submitted: 0,
    encoder: openVideoEncoder({
      output(chunk, metadata) {
        if (instance.active) instance.active.output(chunk, metadata);
        else if (track === instance) retireTrack();
      },
      error(error) {
        instance.active?.error(error);
        if (track === instance) retireTrack();
      },
    }),
  };
  track = instance;
  try { instance.encoder.configure(config); }
  catch (error) { retireTrack(); throw encoderFailure(error); }
  return instance;
}

async function runVideoEncoderPass(
  runs: readonly EvaluatedUniqueRun[],
  cfg: DirectBatchWorkerEncoderConfig,
  usePSkip: boolean,
  jobId: string,
  segmentIndex: number,
): Promise<{
  avcC: Uint8Array<ArrayBuffer>;
  chunks: Uint8Array[];
  chunkSizes: number[];
  chunkFlags: number[];
  chunkRepeatCounts: number[];
  paintedFrames: number;
  paintMs: number;
  encodeMs: number;
  conversionMs: number;
  backpressureMs: number;
  flushMs: number;
  encoderStarts: number;
}> {
  const canvas = ensureSurface(cfg.width, cfg.height);
  const encodedChunks: Uint8Array[] = [];
  const chunkSizes: number[] = [];
  const chunkFlags: number[] = [];
  const chunkRepeatCounts: number[] = [];
  let avcC: Uint8Array<ArrayBuffer> | null = null;
  let encodeError: Error | null = null;
  let lastChunkTimestampUs = Number.NEGATIVE_INFINITY;
  let hasTimestampReordering = false;

  const encoderConfig: AvcVideoEncoderConfig = {
    codec: cfg.codec,
    width: cfg.width,
    height: cfg.height,
    framerate: cfg.fps,
    bitrate: cfg.bitrateKbps * 1_000,
    hardwareAcceleration: cfg.hardwareAcceleration,
    // 'realtime' guarantees bf=0 (strict display-order timestamps) across hardware
    // NVENC/QSV/AMF and OpenH264 encoders so P-Skip & monotonic CFR muxing stay sound.
    latencyMode: 'realtime',
    avc: { format: 'avc' },
  };

  if (track?.encoder.state === 'closed') retireTrack();
  const encoderStarts = track ? 0 : 1;
  const current = track ?? startTrack(encoderConfig);
  clearTimeout(current.expiry);
  const { encoder } = current;
  const timestamp = (index: number) => Math.round(((current.submitted + index) * 1_000_000) / cfg.fps);
  let drained = false;
  const callbacks: VideoEncoderInit = {
    output: (chunk, metadata) => {
      if (metadata?.decoderConfig?.description) {
        const desc = metadata.decoderConfig.description;
        const src =
          ArrayBuffer.isView(desc)
            ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength)
            : new Uint8Array(desc);
        if (!avcC || !encodedChunks.length) {
          avcC = new Uint8Array(src); // owned copy safe for transfer
        } else if (src.byteLength !== avcC.byteLength || src.some((byte, index) => byte !== avcC![index])) {
          // Main muxes each closed segment with exactly one sample description.
          // Never quietly label later access units with the first decoder config.
          encodeError = Object.assign(new Error('WebCodecs decoder configuration changed within a segment.'),
            { fallbackReason: 'decoder-config-changed' });
          return;
        }
      }
      // Independent GOPs have local mux clocks, but WebCodecs receives
      // disjoint times so a stale callback cannot satisfy the next pass.
      if (chunk.timestamp !== timestamp(encodedChunks.length) || chunk.timestamp <= lastChunkTimestampUs) {
        hasTimestampReordering = true;
      } else {
        lastChunkTimestampUs = chunk.timestamp;
      }
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      encodedChunks.push(bytes);
      chunkSizes.push(bytes.byteLength);
      chunkFlags.push(chunk.type === 'key' ? 1 : 0);
    },
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  };

  const frameDurationUs = Math.round(1_000_000 / cfg.fps);
  let encodedIndex = 0;
  let paintedFrames = 0;
  let paintMs = 0;
  let encodeMs = 0;
  let conversionMs = 0;
  let backpressureMs = 0;

  // Keep only pictures referenced by a later non-adjacent run and restrict
  // retained GPU snapshots to the existing per-worker raw-frame byte budget.
  // Every submitted frame still gets its own CFR timestamp. This does not
  // change inter-picture encoder dependencies or join encoded segments.
  const remainingRuns = new Map<string, number>();
  for (const run of runs) if (run.signature !== undefined) {
    remainingRuns.set(run.signature, (remainingRuns.get(run.signature) ?? 0) + 1);
  }
  const retained = new Map<string, VideoFrame>();
  const slots = Math.floor(MAX_RAW_EXPORT_FRAME_BYTES / (cfg.width * cfg.height * 4));
  // Never evict a reusable complete frame to hold only its background.
  // Skip moving-camera segments before consulting any canvas transforms.
  const first = runs[0]!;
  const camera = first.camera;
  const repeated = [...remainingRuns.values()].filter(count => count > 1).length;
  const stationary = runs.every(run => run.camera?.centerX === camera?.centerX &&
    run.camera?.centerY === camera?.centerY && run.camera?.zoom === camera?.zoom &&
    run.camera?.rotationDeg === camera?.rotationDeg);
  const cacheBackground = stationary && slots >= 4 && runs.length > 2 && repeated < slots &&
    first.model.layers.some(layer => layer.render.isBackground && layer.render.opacity === 1);
  if (!cacheBackground) painter.clearBackground();
  if (!stationary || runs.some(run => run.occurrence !== first.occurrence) || repeated >= slots || current.tail?.segment === segmentIndex ||
      current.tail?.occurrence !== first.occurrence || current.tail?.signature !== first.signature) {
    current.tail?.frame.close();
    current.tail = undefined;
  }

  // Prefer complete snapshots over the optional moving-camera scratch space.
  // Enable direct motion raster on both software and hardware-hinted tracks (#2729).
  const moving = !stationary && runs.length > 2;
  const bytesPerFrame = cfg.width * cfg.height * 4;
  const budget = MAX_RAW_EXPORT_FRAME_BYTES - (cacheBackground ? bytesPerFrame : 0);
  const scratch = budget - repeated * bytesPerFrame;
  if (scratch < MOTION_RASTER_BYTES) motionRaster = undefined;
  else if (moving) motionRaster ??= createMotionRaster(cfg.width, cfg.height);
  let raster = moving ? motionRaster : undefined;
  raster?.startSegment();
  const freeBytes = budget - (motionRaster ? MOTION_RASTER_BYTES : 0);
  let motionScene: ReturnType<DirectStagePainter['prepareMotionScene']>;
  let localFrame: VideoFrame | undefined;
  try {
    current.active = callbacks;
    // WebCodecs emits decoderConfig only when it changes, not on every IDR.
    avcC = current.description?.slice() ?? null;
    if (moving) {
      const prepareT0 = performance.now();
      motionScene = painter.prepareMotionScene(runs, freeBytes - repeated * bytesPerFrame);
      paintMs += performance.now() - prepareT0;
    }
    const maxRetained = Math.floor((freeBytes - (motionScene?.byteLength ?? 0)) / bytesPerFrame);
    // Transfer at most one snapshot from the preceding pass within this
    // worker's unchanged media/viewport. Keep the normal per-worker limit.
    const prior = current.tail;
    current.tail = undefined;
    if (prior && maxRetained > 0) {
      retained.set(prior.signature, prior.frame);
    } else prior?.frame.close();
    const context = raster && canvas.getContext('2d');
    for (let i = 0; i < runs.length; i++) {
      if (cancelledJobId === jobId || encodeError) break;
      const run = runs[i]!;
      const signature = run.signature;
      const remaining = signature === undefined ? 0 : (remainingRuns.get(signature) ?? 1) - 1;
      if (signature !== undefined) remainingRuns.set(signature, remaining);
      let retainedFrame = signature === undefined ? undefined : retained.get(signature);

      if (!retainedFrame) {
        await ensureFontsLoaded(run.captions);
        const paintT0 = performance.now();
        const options = {
          cacheBackground,
          motionScene,
          camera: run.camera,
          directOutput: currentViewport,
          solidClear: currentSolidClear,
          captions: run.captions,
          captionArea: STAGE_CAPTION_SAFE_AREA,
          occlusionSplit: run.occlusionSplit,
        };
        if (raster && context) {
          try {
            if (painter.tryPaintBitmaps(context, run.model, options, raster)) {
              // A single GOP can alternate between this raster and Canvas2D.
              // Give WebCodecs RGB in both cases so its native conversion
              // keeps one colour description for the entire segment. Mixing
              // tagged I420 with canvas input can emit a second avcC mid-GOP.
              const conversionStart = performance.now();
              localFrame = new VideoFrame(raster.pixels, {
                format: 'RGBA', codedWidth: cfg.width, codedHeight: cfg.height, timestamp: 0,
              });
              conversionMs += performance.now() - conversionStart;
            }
          } catch { raster = undefined; }
        }
        if (!localFrame) painter.paintFrame(canvas, run.model, options);
        paintMs += performance.now() - paintT0;
        paintedFrames++;
        if (signature !== undefined && remaining > 0 && retained.size < maxRetained) {
          try {
            retainedFrame = localFrame ?? new VideoFrame(canvas, { timestamp: 0 });
            localFrame = undefined;
            retained.set(signature, retainedFrame);
          } catch { /* no optional snapshot: submit from the freshly painted canvas */ }
        }
      }

      const submitCopies = usePSkip ? 1 : run.repeatCount;
      for (let copy = 0; copy < submitCopies; copy++) {
        if (cancelledJobId === jobId || encodeError) break;
        if (encoder.encodeQueueSize >= 8) {
          const waiting = performance.now();
          await waitEncoderBackpressure(encoder);
          backpressureMs += performance.now() - waiting;
        }
        const encT0 = performance.now();
        const vf = new VideoFrame(retainedFrame ?? localFrame ?? canvas, {
          timestamp: timestamp(encodedIndex),
          duration: frameDurationUs,
        });
        try {
          encoder.encode(vf, { keyFrame: encodedIndex === 0 });
        } catch (error) {
          throw encoderFailure(error);
        } finally {
          vf.close();
        }
        encodeMs += performance.now() - encT0;
        chunkRepeatCounts.push(usePSkip ? run.repeatCount : 1);
        encodedIndex++;
      }
      if (i === runs.length - 1 && signature !== undefined && maxRetained > 0 && stationary &&
          track === current && cancelledJobId !== jobId) {
        try {
          const frame = retainedFrame ?? localFrame ?? new VideoFrame(canvas, { timestamp: 0 });
          current.tail = { segment: segmentIndex, signature, occurrence: run.occurrence, frame };
          if (retainedFrame) retained.delete(signature);
          retainedFrame = undefined;
          localFrame = undefined;
        } catch { /* optional cross-GOP snapshot */ }
      }
      localFrame?.close();
      localFrame = undefined;
      if (signature !== undefined && retainedFrame && remaining === 0) {
        retainedFrame.close();
        retained.delete(signature);
      }
    }

    if (cancelledJobId === jobId) {
      throw new Error('Batch video encoding cancelled.');
    }
    const flushT0 = performance.now();
    await encoder.flush().catch(error => { throw encoderFailure(error); });
    const flushMs = performance.now() - flushT0;
    encodeMs += flushMs;
    if (encodeError) throw encoderFailure(encodeError);
    if (hasTimestampReordering) {
      throw Object.assign(
        new Error('WebCodecs VideoEncoder emitted out-of-order B-frame timestamps.'),
        { fallbackReason: 'b-frame-reordering' },
      );
    }
    if (cancelledJobId === jobId || current !== track) throw new Error('Batch video encoding cancelled.');
    if (chunkFlags[0] !== 1) throw encoderFailure('Independent segment must start with a key frame.');
    if (!avcC) throw encoderFailure('WebCodecs VideoEncoder did not emit avcC decoderConfig.');
    if (encodedChunks.length !== chunkRepeatCounts.length) {
      throw encoderFailure(
        `WebCodecs chunk count mismatch: emitted ${encodedChunks.length} vs expected ${chunkRepeatCounts.length}.`,
      );
    }
    current.description = avcC.slice();
    current.submitted += encodedIndex;
    drained = true;
    return {
      encoderStarts,
      avcC,
      chunks: encodedChunks,
      chunkSizes,
      chunkFlags,
      chunkRepeatCounts,
      paintedFrames,
      paintMs: Math.max(0, paintMs - conversionMs),
      encodeMs, conversionMs, backpressureMs, flushMs,
    };
  } finally {
    motionScene?.dispose();
    localFrame?.close();
    for (const frame of retained.values()) frame.close();
    current.active = undefined;
    if (!drained) retireTrack();
    else current.expiry = setTimeout(() => { if (track === current) retireTrack(); }, 2000);
  }
}

async function handleEncodeSegment(msg: DirectBatchWorkerEncodeSegmentMessage): Promise<void> {
  const { jobId, segment } = msg;
  const post = (out: DirectBatchWorkerOutMessage, transfer?: Transferable[]) => {
    if (transfer) {
      workerScope.postMessage(out, transfer);
    } else {
      workerScope.postMessage(out);
    }
  };

  try {
    if (cancelledJobId === jobId || activeJobId !== jobId || !currentProject || !currentEncoderConfig) {
      post({
        type: 'segment-failed',
        jobId,
        segmentIndex: segment.segmentIndex,
        error: 'Worker job state mismatch or cancelled.',
      });
      return;
    }

    const project = currentProject;
    const cfg = currentEncoderConfig;
    const runs: EvaluatedUniqueRun[] = [];
    let lastSig: string | undefined;

    // 1. Fast domain evaluation + eligibility gate + run-length deduplication (~0.088 ms/frame)
    for (const frame of segment.frames) {
      if (cancelledJobId === jobId) {
        post({
          type: 'segment-failed',
          jobId,
          segmentIndex: segment.segmentIndex,
          error: 'Batch video encoding cancelled.',
        });
        return;
      }
      const position = mapProjectTime(project, frame.timeMs);
      const shot = position.shot;
      if (!shot || shot.id !== frame.shotId) {
        post({
          type: 'segment-failed',
          jobId,
          segmentIndex: segment.segmentIndex,
          fallbackReason: 'shot-map-mismatch',
          error: 'Frame shot map mismatch.',
        });
        return;
      }
      const derived = getShotCache(shot);
      const evaluated = evaluateFormalExportFrame(
        project,
        shot,
        frame.shotLocalTimeMs,
        derived.cues,
        currentDialogueSilence,
        undefined,
        frame.compositionSampleTimeMs,
        position.occurrenceId,
      );
      const camera = derived.cameraAt(
        derived.authoringClock
          ? resolveExportFrameAuthoringTime(evaluated.evaluatedShot.timeMs, shot.durationMs)
          : evaluated.evaluatedShot.timeMs,
      );
      const model = buildStageRenderModel(project, evaluated.evaluatedShot, currentAssetUrls, undefined, {
        camera,
        collectCandidates: false,
      });
      const occlusionSplit = resolveCharacterPropOcclusionSplits({
        project,
        shot,
        timeMs: model.timeMs,
        layers: model.layers.flatMap((stageLayer) => {
          const sourceLayer = shot.layers.find((row) => row.id === stageLayer.id);
          if (!sourceLayer) return [];
          return [{
            id: stageLayer.id,
            layer: sourceLayer,
            effectiveDepth: stageLayer.effectiveDepth,
            visible: stageLayer.render.visible,
            opacity: stageLayer.render.opacity,
            parts: stageLayer.parts.map((part) => ({
              characterPartId: part.characterPartId,
              drawOrder: part.drawOrder,
            })),
          }];
        }),
      });
      const hasOcclusionSplits = Boolean(
        occlusionSplit &&
        (occlusionSplit.hiddenPartIdsByCharacterId.size > 0 || occlusionSplit.frontOverlaysAfterPropId.size > 0),
      );
      if (derived.hasMaskTargets) resolveDirectMasks(model, camera, project.assets);
      const check = canDirectPaintModel(model, {
        hasCoverageMasks: derived.hasMaskTargets,
        hasOcclusionSplits,
        hasExplicitBackground: Boolean(currentViewport?.fill),
      });
      if (!check.supported) {
        post({
          type: 'segment-unsupported',
          jobId,
          segmentIndex: segment.segmentIndex,
          fallbackReason: check.reason ?? 'unsupported-stage-feature',
          error: `Unsupported direct-paint feature: ${check.reason ?? 'unknown'}`,
        });
        return;
      }
      const captions = resolveActiveSubtitleCaptions(
        project.subtitleStyles,
        derived.cues,
        evaluated.evaluatedShot.timeMs,
        derived.captionShot,
        project.characters,
      );
      const sig = buildDirectFrameSignature(model, camera ?? null, captions, occlusionSplit ?? null);
      const occurrence = JSON.stringify([shot.id, position.occurrenceId]);
      if (sig !== undefined && sig === lastSig && runs.at(-1)?.occurrence === occurrence) {
        runs[runs.length - 1]!.repeatCount++;
      } else {
        lastSig = sig;
        runs.push({
          signature: sig, occurrence,
          model,
          camera: camera ?? null,
          captions,
          occlusionSplit: occlusionSplit ?? null,
          repeatCount: 1,
        });
      }
    }

    // 2. Encode unique frames locally. Only the compressed stream leaves the worker.
    const hasRepeats = runs.length < segment.frames.length;
    const capKey = `${cfg.codec}:${cfg.hardwareAcceleration}:${cfg.width}x${cfg.height}@${cfg.fps}:${cfg.bitrateKbps}`;
    const knownPSkip = pskipCapabilityCache.get(capKey);
    const tryPSkip = hasRepeats && knownPSkip !== false;

    let pass = await runVideoEncoderPass(runs, cfg, tryPSkip, jobId, segment.segmentIndex);
    const avccSupportsPSkip = canExpandAvccWithPSkip(pass.avcC);
    pskipCapabilityCache.set(capKey, avccSupportsPSkip);

    // A supported decoder configuration is necessary but not sufficient. The
    // actual access units and hold lengths must also meet the same expansion
    // contract enforced by Main before muxing. If that proof fails, re-encode
    // only this GOP with ordinary CFR submissions; keep other verified segments.
    // Remember only avcC support, not a run-specific rejection (e.g. long POC=0
    // hold), so another compatible GOP can still benefit from P-Skip.
    let expands = avccSupportsPSkip;
    if (tryPSkip && expands) {
      try {
        expands = Boolean(expandAvccGopWithPSkip(pass.avcC, pass.chunks.map((data, index) => ({
          data, isSync: pass.chunkFlags[index] === 1, repeatCount: pass.chunkRepeatCounts[index]!,
        }))));
      } catch { expands = false; }
    }
    const discarded = tryPSkip && !expands ? {
      encoderStarts: pass.encoderStarts, conversionMs: pass.conversionMs, backpressureMs: pass.backpressureMs, flushMs: pass.flushMs,
    } : undefined;
    let discardedPass: ExportEncodedVideoBatchSegment['discardedPass'];
    if (tryPSkip && !expands) {
      discardedPass = { ...(!pass.paintedFrames && { carried: true }), paintedFrames: pass.paintedFrames, paintMs: pass.paintMs, encodeMs: pass.encodeMs };
      pass = await runVideoEncoderPass(runs, cfg, false, jobId, segment.segmentIndex);
    }

    const packedChunks = packChunks(pass.chunks);
    const outMsg: DirectBatchWorkerOutMessage = {
      type: 'segment-done',
      jobId,
      segmentIndex: segment.segmentIndex,
      avcC: pass.avcC,
      hardwareAccelerated: cfg.hardwareAccelerated,
      codec: cfg.codec,
      totalFrames: segment.frames.length,
      uniqueFrames: runs.length,
      paintedFrames: pass.paintedFrames,
      ...(!pass.paintedFrames && { carried: true as const }),
      ...(discardedPass && { discardedPass }),
      paintMs: pass.paintMs + (discardedPass?.paintMs ?? 0),
      encodeMs: pass.encodeMs + (discardedPass?.encodeMs ?? 0),
      conversionMs: pass.conversionMs + (discarded?.conversionMs ?? 0),
      backpressureMs: pass.backpressureMs + (discarded?.backpressureMs ?? 0),
      encoderStarts: pass.encoderStarts + (discarded?.encoderStarts ?? 0),
      flushMs: pass.flushMs + (discarded?.flushMs ?? 0),
      ...(tryPSkip ? { pskipSupported: expands } : !avccSupportsPSkip ? { pskipSupported: false } : {}),
      chunks: packedChunks,
      chunkSizes: pass.chunkSizes,
      chunkFlags: pass.chunkFlags,
      chunkRepeatCounts: pass.chunkRepeatCounts,
    };
    post(outMsg, [packedChunks.buffer, pass.avcC.buffer]);
  } catch (error) {
    retireTrack();
    const fallbackReason =
      error && typeof error === 'object' && 'fallbackReason' in error && typeof error.fallbackReason === 'string'
        ? error.fallbackReason
        : undefined;
    post({
      type: 'segment-failed',
      jobId,
      segmentIndex: segment.segmentIndex,
      ...(fallbackReason ? { fallbackReason } : {}),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleEncodePngChunk(msg: DirectBatchWorkerEncodePngChunkMessage): Promise<void> {
  const { jobId, chunkId, width, height, frames } = msg;
  const post = (out: DirectBatchWorkerOutMessage, transfer?: Transferable[]) => {
    if (transfer) {
      workerScope.postMessage(out, transfer);
    } else {
      workerScope.postMessage(out);
    }
  };

  try {
    if (cancelledJobId === jobId || activeJobId !== jobId || !currentProject) {
      post({
        type: 'segment-failed',
        jobId,
        segmentIndex: chunkId,
        error: 'Worker job state mismatch or cancelled.',
      });
      return;
    }

    const project = currentProject;
    const canvas = ensureSurface(width, height);
    // A single PNG repair has no other frame to match within this chunk.
    const sigToUnique = frames.length === 1 ? undefined : new Map<string, number>();
    const uniquePngBuffers: Uint8Array[] = [];
    const uniquePngSizes: number[] = [];
    const frameIndices: number[] = [];
    const frameUniqueMap: number[] = [];
    let paintMs = 0;
    let encodeMs = 0;

    for (const frame of frames) {
      if (cancelledJobId === jobId) {
        post({
          type: 'segment-failed',
          jobId,
          segmentIndex: chunkId,
          error: 'Batch PNG encoding cancelled.',
        });
        return;
      }
      const position = mapProjectTime(project, frame.timeMs);
      const shot = position.shot;
      if (!shot || shot.id !== frame.shotId) {
        post({
          type: 'segment-failed',
          jobId,
          segmentIndex: chunkId,
          fallbackReason: 'shot-map-mismatch',
          error: 'Frame shot map mismatch.',
        });
        return;
      }
      const derived = getShotCache(shot);
      const evaluated = evaluateFormalExportFrame(
        project,
        shot,
        frame.shotLocalTimeMs,
        derived.cues,
        currentDialogueSilence,
        undefined,
        frame.compositionSampleTimeMs,
        position.occurrenceId,
      );
      const camera = derived.cameraAt(
        derived.authoringClock
          ? resolveExportFrameAuthoringTime(evaluated.evaluatedShot.timeMs, shot.durationMs)
          : evaluated.evaluatedShot.timeMs,
      );
      const model = buildStageRenderModel(project, evaluated.evaluatedShot, currentAssetUrls, undefined, {
        camera,
        collectCandidates: false,
      });
      const occlusionSplit = resolveCharacterPropOcclusionSplits({
        project,
        shot,
        timeMs: model.timeMs,
        layers: model.layers.flatMap((stageLayer) => {
          const sourceLayer = shot.layers.find((row) => row.id === stageLayer.id);
          if (!sourceLayer) return [];
          return [{
            id: stageLayer.id,
            layer: sourceLayer,
            effectiveDepth: stageLayer.effectiveDepth,
            visible: stageLayer.render.visible,
            opacity: stageLayer.render.opacity,
            parts: stageLayer.parts.map((part) => ({
              characterPartId: part.characterPartId,
              drawOrder: part.drawOrder,
            })),
          }];
        }),
      });
      const hasOcclusionSplits = Boolean(
        occlusionSplit &&
        (occlusionSplit.hiddenPartIdsByCharacterId.size > 0 || occlusionSplit.frontOverlaysAfterPropId.size > 0),
      );
      if (derived.hasMaskTargets) resolveDirectMasks(model, camera, project.assets);
      const check = canDirectPaintModel(model, {
        hasCoverageMasks: derived.hasMaskTargets,
        hasOcclusionSplits,
        hasExplicitBackground: Boolean(currentViewport?.fill),
      });
      if (!check.supported) {
        post({
          type: 'segment-failed',
          jobId,
          segmentIndex: chunkId,
          fallbackReason: check.reason ?? 'unsupported-stage-feature',
          error: `Unsupported direct-paint feature: ${check.reason ?? 'unknown'}`,
        });
        return;
      }
      const captions = resolveActiveSubtitleCaptions(
        project.subtitleStyles,
        derived.cues,
        evaluated.evaluatedShot.timeMs,
        derived.captionShot,
        project.characters,
      );
      const sig = sigToUnique
        ? buildDirectFrameSignature(model, camera ?? null, captions, occlusionSplit ?? null)
        : undefined;
      let uniqueIdx = sig === undefined ? undefined : sigToUnique?.get(sig);
      if (uniqueIdx === undefined) {
        await ensureFontsLoaded(captions);
        const paintT0 = performance.now();
        painter.paintFrame(canvas, model, {
          camera: camera ?? null,
          directOutput: currentViewport,
          solidClear: currentSolidClear,
          captions,
          captionArea: STAGE_CAPTION_SAFE_AREA,
          occlusionSplit: occlusionSplit ?? null,
        });
        paintMs += performance.now() - paintT0;

        const encT0 = performance.now();
        const blob = await canvas.convertToBlob({ type: 'image/png' });
        if (blob.type !== 'image/png' || blob.size <= 8) {
          throw new Error('Worker OffscreenCanvas returned invalid PNG Blob.');
        }
        const pngBytes = new Uint8Array(await blob.arrayBuffer());
        encodeMs += performance.now() - encT0;

        uniqueIdx = uniquePngBuffers.length;
        if (sig !== undefined) sigToUnique?.set(sig, uniqueIdx);
        uniquePngBuffers.push(pngBytes);
        uniquePngSizes.push(pngBytes.byteLength);
      }
      frameIndices.push(frame.frameIndex);
      frameUniqueMap.push(uniqueIdx);
    }

    const packedPngs = packChunks(uniquePngBuffers);
    const outMsg: DirectBatchWorkerOutMessage = {
      type: 'png-chunk-done',
      jobId,
      chunkId,
      paintedFrames: uniquePngBuffers.length,
      paintMs,
      encodeMs,
      frameIndices,
      frameUniqueMap,
      uniquePngs: packedPngs,
      uniquePngSizes,
    };
    post(outMsg, [packedPngs.buffer]);
  } catch (error) {
    post({
      type: 'segment-failed',
      jobId,
      segmentIndex: chunkId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

let messageChain: Promise<void> = Promise.resolve();

async function processWorkerMessage(msg: DirectBatchWorkerInMessage): Promise<void> {
  if (msg.type === 'init') {
    try {
      retireTrack();
      activeJobId = msg.jobId;
      if (cancelledJobId === msg.jobId) cancelledJobId = null;
      currentProject = msg.project;
      pngRequestId = msg.requestId;
      currentCameraMode = msg.cameraMode;
      currentDialogueSilence = msg.dialogueSilence;
      currentSolidClear = Boolean(msg.solidClear);
      currentEncoderConfig = msg.encoderConfig;
      motionRaster = undefined;
      shotCache.clear();
      // The PNG coordinator compares the complete bytes. Any removed asset
      // also invalidates local rasters in releaseAsset during loadMediaEntries.
      painter.clearCaches(Boolean(msg.retainIds?.length && !msg.media.length));
      const urls: Record<string, string> = {};
      const retained = new Set(msg.retainIds);
      for (const id of retained) urls[id] = 'direct://' + id;
      for (const m of msg.media) {
        urls[m.assetId] = `direct://${m.assetId}`;
      }
      currentAssetUrls = urls;
      currentViewport = computeDirectViewport(msg.project.width, msg.project.height, msg.renderSettings);
      await painter.loadMediaEntries(msg.media, retained);
      workerScope.postMessage({
        type: 'ready',
        jobId: msg.jobId,
      } satisfies DirectBatchWorkerOutMessage);
    } catch (error) {
      workerScope.postMessage({
        type: 'segment-failed',
        jobId: msg.jobId,
        segmentIndex: -1,
        error: error instanceof Error ? error.message : String(error),
      } satisfies DirectBatchWorkerOutMessage);
    }
    return;
  }
  if (msg.type === 'encode-segment') {
    await handleEncodeSegment(msg);
  } else if (msg.type === 'encode-png-chunk') {
    await handleEncodePngChunk(msg);
  } else if (msg.type === 'encode-png-continuation') {
    const resident = currentProject && pngRequestId ? { project: currentProject, requestId: pngRequestId } : undefined;
    const next = applyPngOffsets(resident, msg);
    if (!next) {
      workerScope.postMessage({ type: 'segment-failed', jobId: msg.jobId, segmentIndex: msg.chunkId,
        error: 'The prior PNG batch is no longer resident.' });
      return;
    }
    activeJobId = msg.jobId;
    if (cancelledJobId === msg.jobId) cancelledJobId = null;
    currentProject = next.project;
    pngRequestId = next.requestId;
    shotCache.clear();
    await handleEncodePngChunk({
      type: 'encode-png-chunk',
      jobId: msg.jobId,
      chunkId: msg.chunkId,
      width: msg.width,
      height: msg.height,
      frames: msg.frames,
    });
  }
}

workerScope.onmessage = (
  event: MessageEvent<DirectBatchWorkerInMessage>,
) => {
  const msg = event.data;
  if (msg.type === 'cancel') {
    cancelledJobId = msg.jobId;
    if (activeJobId === msg.jobId) retireTrack();
    return;
  }
  messageChain = messageChain.then(
    () => processWorkerMessage(msg),
    () => processWorkerMessage(msg),
  );
};
