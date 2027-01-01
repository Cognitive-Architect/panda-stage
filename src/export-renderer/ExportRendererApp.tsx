import type { ExportRasterCapture } from '../shared/export-production-check';
import { sequenceSubtitleCaptions } from '../domain/services/EditorialPresentationService';
import { compositeEditorialCanvases } from './editorial-transition-canvas';
import { resolveCompositionDialogues } from '../domain/composition-playback';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Konva from 'konva';
import { evaluateShotAtTime } from '../domain/evaluate-shot-at-time';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { prepareShotCamera } from '../domain/shot-camera';
import { resolveExportFrameAuthoringTime } from '../domain/timeline/frame-grid';
import type { Project } from '../domain/models/project';
import type {
  ExportLoadFormalRequest,
  ExportLoadProbeRequest,
  ExportRenderFrameRequest,
} from '../shared/export-types';
import {
  EXPORT_DRAW_MODE_QUERY_PARAM,
  EXPORT_DIRTY_RECTS_QUERY_PARAM,
  EXPORT_DIRECT_TARGET_QUERY_PARAM,
  EXPORT_FRAME_TIMING_QUERY_PARAM,
  parseExportDrawMode,
} from '../shared/export-draw-mode';
import {
  EXPORT_PNG_MODE_QUERY_PARAM,
  parseExportPngMode,
} from '../shared/export-png-mode';
import {
  PROBE_CHARACTER_ASSET_ID,
  PROBE_CHARACTER_LAYER_ID,
  PROBE_PROJECT,
  PROBE_SHOT,
  PROBE_SUBTITLE_CUES,
} from '../shared/probe/probe-project';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../shared/preview/dialogue-subtitle';
import { evaluateSubtitleAtTime } from '../shared/preview/subtitle-engine';
import { CanvasStage } from '../renderer/stage/CanvasStage';
import { PROBE_ASSET_URLS } from '../renderer/stage/probe-assets';
import { evaluateFormalExportFrame } from './evaluateExportShotAtTime';
import { resolveProductPreviewSubtitleStyle } from '../renderer/shell/productPreviewModel';
import {
  isExactExportFrameDrawn,
  exportFrameRenderToken,
  isExactExportFrameReady,
  isOutgoingExportFrameReady,
  readExportStageReadiness,
} from './export-frame-readiness';
import { captureExportStageCanvas, composeCapturedExportOutput, ExportOutputSurfaces } from './stage-capture';
import { resolveDirectExportViewport } from '../shared/stage/direct-export-viewport';
import { FormalImageUrls } from './formal-image-urls';
import { WorkerPngEncoder } from './worker-png-encoder';
import { canEncodePngSnapshot } from './png-encode-core';
import { encodeAacWithWebCodecs } from './webcodecs-aac-encoder';
import { DirectFormalSession } from './direct-formal-session';
import { DirectBatchCoordinator } from './direct-batch-coordinator';
import { storeExportVideoFrame, touchExportVideoFrame } from '../shared/export-video-frame-cache';

const exportStageDrawMode = parseExportDrawMode(
  new URLSearchParams(window.location.search).get(EXPORT_DRAW_MODE_QUERY_PARAM),
) ?? 'legacy-raf';
// Compare on the formal path without making unverified installed Windows
// behavior the default.
const exportDirtyRects = new URLSearchParams(window.location.search).get(EXPORT_DIRTY_RECTS_QUERY_PARAM) === 'true';
const exportFrameTimingEnabled =
  new URLSearchParams(window.location.search).get(
    EXPORT_FRAME_TIMING_QUERY_PARAM,
  ) === 'true';
const exportPngMode =
  parseExportPngMode(
    new URLSearchParams(window.location.search).get(
      EXPORT_PNG_MODE_QUERY_PARAM,
    ),
  ) ?? 'legacy-blob';

if (exportStageDrawMode === 'explicit-sync') {
  // This hidden renderer has its own Chromium process; editor Preview retains
  // Konva's normal automatic and rAF-scheduled drawing behavior.
  Konva.autoDrawEnabled = false;
}

function canvasToPngBytes(
  canvas: HTMLCanvasElement,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('隐藏舞台无法生成 PNG Blob。'));
        return;
      }
      void blob.arrayBuffer().then(
        (buffer) => resolve(new Uint8Array(buffer)),
        (error: unknown) => reject(error),
      );
    }, 'image/png');
  });
}

export function ExportRendererApp(): React.JSX.Element {
  const evidenceParameters = new URLSearchParams(window.location.search);
  const collectHorizontalFlipEvidence =
    evidenceParameters.get('issue47FlipEvidence') === 'true';
  const flipProbeHorizontally =
    evidenceParameters.get('issue47FlipX') === 'true';
  const collectExactFrameEvidence =
    evidenceParameters.get('issue573ExactFrameProbe') === 'true';
  const probeProject = useMemo(() => {
    if (!collectHorizontalFlipEvidence) return PROBE_PROJECT;
    const characterLayer = PROBE_SHOT.layers.find(
      (layer) => layer.id === PROBE_CHARACTER_LAYER_ID,
    );
    if (!characterLayer) {
      throw new Error('Issue #47 probe character layer is missing.');
    }
    return {
      ...PROBE_PROJECT,
      shots: [
        {
          ...PROBE_SHOT,
          name: 'Issue #47 production flip probe',
          backgroundLayerId: null,
          layers: [
            {
              ...characterLayer,
              x: PROBE_PROJECT.width / 2,
              y: PROBE_PROJECT.height / 2,
              flipX: flipProbeHorizontally,
            },
          ],
          timelineEvents: [],
        },
      ],
    };
  }, [collectHorizontalFlipEvidence, flipProbeHorizontally]);
  const [formalLoad, setFormalLoad] = useState<{
    request: ExportLoadFormalRequest;
    assetUrls: Readonly<Record<string, string>>;
  } | null>(null);
  const formalRequest = formalLoad?.request ?? null;
  const formalImagesRef = useRef<FormalImageUrls | null>(null);
  const clearFormalAssetUrls = useCallback(() => {
    formalImagesRef.current?.clear();
  }, []);
  const [videoFrameUrls, setVideoFrameUrls] = useState<
    Readonly<Record<string, string>>
  >({});
  const videoFrameUrlsRef = useRef<Map<string, string>>(new Map());
  const clearVideoFrameUrls = useCallback(() => {
    if (videoFrameUrlsRef.current.size === 0) return;
    for (const url of videoFrameUrlsRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    videoFrameUrlsRef.current.clear();
    setVideoFrameUrls({});
  }, []);
  const project: Project = formalRequest?.project ?? probeProject;
  const [probeDurationMs, setProbeDurationMs] = useState(PROBE_SHOT.durationMs);
  const [frameRequest, setFrameRequest] =
    useState<ExportRenderFrameRequest | null>(null);
  // A scoped preparation need not contain media for earlier Shots.
  // Mount the same source position as the first scheduled frame before acknowledging load.
  const requestedTimeMs = frameRequest?.timeMs ?? formalRequest?.initialSourceTimeMs ?? 0;
  const formalPosition = formalRequest
    ? mapProjectTime(project, requestedTimeMs)
    : null;
  const transition = formalRequest?.outputLayerId ? undefined : formalPosition?.transition;
  const outgoingShot = transition?.outgoingShot;
  const outgoingTimeMs = transition?.outgoingTimeMs ?? 0;
  const outgoing = useMemo(() => {
    if (!formalRequest || !outgoingShot) return null;
    const captionShot = { ...outgoingShot, dialogues: resolveCompositionDialogues(project, outgoingShot) };
    const cues = buildDialogueSubtitleCues(captionShot.dialogues);
    const visual = evaluateFormalExportFrame(project, outgoingShot, outgoingTimeMs, cues, formalRequest.dialogueSilence,
      undefined, undefined, transition?.outgoingOccurrenceId);
    const timeMs = outgoingShot.camera?.mode === 'manual' || outgoingShot.camera?.mode === 'hybrid'
      ? resolveExportFrameAuthoringTime(visual.evaluatedShot.timeMs, outgoingShot.durationMs) : visual.evaluatedShot.timeMs;
    return { ...visual, camera: prepareShotCamera(project, outgoingShot, formalRequest.cameraMode)(timeMs),
      captions: resolveActiveSubtitleCaptions(project.subtitleStyles, cues, visual.evaluatedShot.timeMs, captionShot, project.characters) };
  }, [formalRequest, outgoingShot, outgoingTimeMs, project, transition?.outgoingOccurrenceId]);
  const primaryStage = useRef<Konva.Stage | null>(null), outgoingStage = useRef<Konva.Stage | null>(null);
  const projectShot = formalPosition?.shot ?? project.shots[0];
  if (!projectShot) {
    throw new Error('Export renderer Project must contain a Shot.');
  }
  const readyAnnouncedRef = useRef(false);
  const stageReadyRef = useRef(false);
  const loadedJobIdRef = useRef<string | null>(null);
  const loadedFormalProjectRef = useRef<Project | null>(null);
  const pendingLoadRef = useRef<ExportLoadProbeRequest | null>(null);
  const pendingFormalLoadRef = useRef<ExportLoadFormalRequest | null>(null);
  const activeFrameRef = useRef<ExportRenderFrameRequest | null>(null);
  const activeFrameStartedAtRef = useRef<number | null>(null);
  const captureInFlightRef = useRef(false);
  const surfacesRef = useRef<ExportOutputSurfaces | null>(null);
  const loadedRgbaAttemptRef = useRef<string | undefined>(undefined);
  const cancelledJobIdsRef = useRef(new Set<string>());
  const workerPngEncoderRef = useRef<WorkerPngEncoder | null>(null);
  const directSessionRef = useRef<DirectFormalSession | null>(null);
  const directBatchRef = useRef<DirectBatchCoordinator | null>(null);
  const directPainterDisabled = useMemo(
    () => new URLSearchParams(window.location.search).get('directPainter') === '0',
    [],
  );

  const shot = useMemo(
    () => formalRequest
      ? projectShot
      : { ...projectShot, durationMs: probeDurationMs },
    [formalRequest, probeDurationMs, projectShot],
  );
  const editorialCaptions = formalRequest && !formalRequest.outputLayerId
    ? sequenceSubtitleCaptions(project, requestedTimeMs) : undefined;
  const outgoingEditorialCaptions = transition ? sequenceSubtitleCaptions(project, requestedTimeMs, 'outgoing') : undefined;
  const overlayCaptions = transition ? sequenceSubtitleCaptions(project, requestedTimeMs, 'overlay') : undefined;
  const hasEditorialText = !!(editorialCaptions?.length || outgoingEditorialCaptions?.length || overlayCaptions?.length);
  const directOutput = useMemo(
    () => hasEditorialText ? undefined : resolveDirectExportViewport(formalRequest, shot, exportStageDrawMode,
      new URLSearchParams(window.location.search).get(EXPORT_DIRECT_TARGET_QUERY_PARAM)),
    [formalRequest, shot, hasEditorialText],
  );
  const shotLocalTimeMs = formalRequest
    ? formalPosition?.shotLocalTimeMs ?? 0
    : requestedTimeMs;
  const exportAssetUrls = useMemo(() => {
    if (formalLoad) {
      return Object.keys(videoFrameUrls).length > 0
        ? { ...formalLoad.assetUrls, ...videoFrameUrls }
        : formalLoad.assetUrls;
    }
    if (!collectExactFrameEvidence) return PROBE_ASSET_URLS;
    const characterUrl = PROBE_ASSET_URLS[PROBE_CHARACTER_ASSET_ID];
    if (!characterUrl) return PROBE_ASSET_URLS;
    const frame = requestedTimeMs >= 500 ? 'b' : 'a';
    return {
      ...PROBE_ASSET_URLS,
      [PROBE_CHARACTER_ASSET_ID]: `${characterUrl}?issue573-frame=${frame}`,
    };
  }, [formalLoad, collectExactFrameEvidence, requestedTimeMs, videoFrameUrls]);
  const captionShot = useMemo(() => ({ ...shot, dialogues: resolveCompositionDialogues(project, shot) }), [project, shot]);
  const subtitleCues = useMemo(
    () => formalRequest ? buildDialogueSubtitleCues(captionShot.dialogues) : PROBE_SUBTITLE_CUES,
    [formalRequest, captionShot.dialogues],
  );
  const { subtitle, evaluatedShot, evaluateMs, evaluationToken } = useMemo(() => {
    const startedAt = formalRequest || exportFrameTimingEnabled ? performance.now() : null;
    // Stamp only an evaluation performed on behalf of the active request.
    // Reusing a previously evaluated pose must not duplicate its duration.
    const evaluationToken = activeFrameRef.current ? exportFrameRenderToken(activeFrameRef.current) : undefined;
    if (formalRequest) {
      const evaluation = evaluateFormalExportFrame(
        project,
        shot,
        shotLocalTimeMs,
        subtitleCues,
        formalRequest.dialogueSilence,
        formalRequest.outputLayerId,
        frameRequest?.compositionSampleTimeMs,
        formalPosition?.occurrenceId,
      );
      return { ...evaluation, evaluationToken, evaluateMs: startedAt === null ? null : performance.now() - startedAt };
    }
    const evaluatedBaseShot = evaluateShotAtTime(shot, shotLocalTimeMs, project);
    return {
      subtitle: evaluateSubtitleAtTime(subtitleCues, evaluatedBaseShot.timeMs),
      evaluatedShot: evaluatedBaseShot,
      evaluationToken,
      evaluateMs: startedAt === null ? null : performance.now() - startedAt,
    };
  }, [
    formalRequest,
    frameRequest?.compositionSampleTimeMs,
    formalPosition?.occurrenceId,
    project,
    shot,
    shotLocalTimeMs,
    subtitleCues,
  ]);
  const cameraPlan = useMemo(
    () => formalRequest && !formalRequest.outputLayerId
      ? prepareShotCamera(project, shot, formalRequest.cameraMode)
      : null,
    [formalRequest, project, shot],
  );
  const cameraTimeMs = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
    ? resolveExportFrameAuthoringTime(evaluatedShot.timeMs, shot.durationMs)
    : evaluatedShot.timeMs;
  const camera = cameraPlan?.(cameraTimeMs);
  const captionStyle = formalRequest
    ? resolveProductPreviewSubtitleStyle(project, subtitle)
    : undefined;
  const captions = useMemo(() => !formalRequest || formalRequest.outputLayerId ? undefined :
    resolveActiveSubtitleCaptions(project.subtitleStyles, subtitleCues, evaluatedShot.timeMs, captionShot, project.characters),
  [formalRequest, project.subtitleStyles, project.characters, subtitleCues, evaluatedShot.timeMs, captionShot]);

  const acknowledgeLoad = useCallback((request: ExportLoadProbeRequest) => {
    window.pandaStageHidden.probeLoaded({
      jobId: request.jobId,
      acknowledged: true,
    });
  }, []);

  const acknowledgeFormalLoad = useCallback((request: ExportLoadFormalRequest) => {
    formalImagesRef.current?.acknowledge(request.jobId);
    window.pandaStageHidden.formalLoaded({
      jobId: request.jobId,
      acknowledged: true,
    });
  }, []);

  const failFrame = useCallback(
    (request: ExportRenderFrameRequest, error: unknown) => {
      activeFrameRef.current = null;
      activeFrameStartedAtRef.current = null;
      captureInFlightRef.current = false;
      window.pandaStageHidden.frameFailed({
        jobId: request.jobId,
        frameIndex: request.frameIndex,
        timeMs: request.timeMs,
        ...(request.shotId === undefined
          ? {}
          : {
              shotId: request.shotId,
              shotLocalTimeMs: request.shotLocalTimeMs,
            }),
        error: error instanceof Error ? error.message : '隐藏帧渲染失败。',
      });
    },
    [],
  );

  useEffect(() => {
    const removeLoadListener = window.pandaStageHidden.onLoadProbe((request) => {
      clearVideoFrameUrls();
      directSessionRef.current?.reset();
      surfacesRef.current = null;
      loadedRgbaAttemptRef.current = undefined;
      workerPngEncoderRef.current?.close('PNG encoder released for probe export.');
      workerPngEncoderRef.current = null;
      cancelledJobIdsRef.current.delete(request.jobId);
      loadedJobIdRef.current = request.jobId;
      loadedFormalProjectRef.current = null;
      pendingFormalLoadRef.current = null;
      clearFormalAssetUrls();
      setFormalLoad(null);
      setProbeDurationMs(request.durationMs);
      if (stageReadyRef.current) {
        acknowledgeLoad(request);
      } else {
        pendingLoadRef.current = request;
      }
    });
    const removeFormalLoadListener = window.pandaStageHidden.onLoadFormal(
      ({ retainedMedia, releaseSources, ...wire }) => {
        const formalImages = formalImagesRef.current ?? (formalImagesRef.current = new FormalImageUrls());
        const media = formalImages.expand(wire.project.id, wire.media, retainedMedia);
        if (!media) {
          window.pandaStageHidden.formalLoaded({ jobId: wire.jobId, acknowledged: false, reason: 'INHERITED_MEDIA_UNAVAILABLE' });
          return;
        }
        // The Stage and direct-target guards see the entire proven manifest.
        const request: ExportLoadFormalRequest = { ...wire, media };
        clearVideoFrameUrls();
        surfacesRef.current = null;
        loadedRgbaAttemptRef.current = request.rgbaAttemptId;
        workerPngEncoderRef.current?.close('PNG encoder replaced for formal export.');
        workerPngEncoderRef.current =
          !request.rgbaAttemptId && exportPngMode === 'worker-png'
            ? new WorkerPngEncoder({ jobId: request.jobId })
            : null;
        console.info(
          'PANDA_STAGE_O2_JOB_MODE ' +
            JSON.stringify({
              jobId: request.jobId,
              drawMode: exportStageDrawMode,
              framePayload: request.rgbaAttemptId ? 'rgba8' : 'png',
              pngMode: request.rgbaAttemptId ? null : exportPngMode,
            }),
        );
        cancelledJobIdsRef.current.delete(request.jobId);
        loadedJobIdRef.current = request.jobId;
        loadedFormalProjectRef.current = request.project;
        pendingLoadRef.current = null;
        pendingFormalLoadRef.current = request;
        stageReadyRef.current = false;
        activeFrameRef.current = null;
        activeFrameStartedAtRef.current = null;
        captureInFlightRef.current = false;
        setFrameRequest(null);
        // CanvasStage resolves assets during its first commit. Publish this
        // frozen project and its URLs together, not in a later React effect.
        const assetUrls = formalImages.replace(request.project.id, request.media, request.jobId, releaseSources && !retainedMedia);
        if (!directPainterDisabled) {
          const direct = directSessionRef.current ?? (directSessionRef.current = new DirectFormalSession());
          direct.loadFormal(request, assetUrls);
        }
        setFormalLoad({ request, assetUrls });
      },
    );
    const removeFrameListener = window.pandaStageHidden.onRenderFrame(
      (request) => {
        if (cancelledJobIdsRef.current.has(request.jobId)) {
          return;
        }
        if (loadedJobIdRef.current !== request.jobId) {
          failFrame(
            request,
            new Error(`隐藏窗口尚未加载 Job ${request.jobId}。`),
          );
          return;
        }
        const formalProject = loadedFormalProjectRef.current;
        if (formalProject) {
          const position = mapProjectTime(formalProject, request.timeMs);
          if (
            !position.shot ||
            request.shotId !== position.shot.id ||
            request.shotLocalTimeMs !== position.shotLocalTimeMs
          ) {
            failFrame(
              request,
              new Error('Formal export frame did not match the Project Shot map.'),
            );
            return;
          }
        } else if (
          request.shotId !== undefined ||
          request.shotLocalTimeMs !== undefined
        ) {
          failFrame(request, new Error('Probe frame included formal Shot identity.'));
          return;
        }
        if (activeFrameRef.current || captureInFlightRef.current) {
          window.pandaStageHidden.frameFailed({
            jobId: request.jobId,
            frameIndex: request.frameIndex,
            timeMs: request.timeMs,
            ...(request.shotId === undefined
              ? {}
              : {
                  shotId: request.shotId,
                  shotLocalTimeMs: request.shotLocalTimeMs,
                }),
            error: '隐藏窗口仍在处理上一帧。',
          });
          return;
        }
        if (request.rgbaAttemptId !== loadedRgbaAttemptRef.current) {
          failFrame(request, new Error('Frame transport did not match the loaded export attempt.'));
          return;
        }
        const cache = videoFrameUrlsRef.current;
        for (const key of request.videoFrameCacheTouches ?? []) touchExportVideoFrame(cache, key);
        if (request.videoFrames?.length) {
          for (const entry of request.videoFrames) {
            const nextUrl = URL.createObjectURL(
              new Blob([entry.bytes], { type: entry.mimeType }),
            );
            storeExportVideoFrame(cache, entry.assetId, nextUrl, (url) => URL.revokeObjectURL(url));
          }
          setVideoFrameUrls(Object.fromEntries(cache.entries()));
        }
        activeFrameRef.current = request;
        activeFrameStartedAtRef.current = performance.now();
        stageReadyRef.current = false;

        // Phase 2 headless DirectStagePainter fast path: bypasses React 19 + Konva completely!
        const direct = !directPainterDisabled ? directSessionRef.current : null;
        if (direct && formalProject && !request.videoFrames?.length && videoFrameUrlsRef.current.size === 0) {
          captureInFlightRef.current = true;
          void direct
            .tryPaintFrame(request, false)
            .then(async (painted) => {
              if (cancelledJobIdsRef.current.has(request.jobId) || activeFrameRef.current !== request) {
                captureInFlightRef.current = false;
                return;
              }
              if (!painted) {
                // Transparent fallback to React + Konva for unsupported advanced features.
                captureInFlightRef.current = false;
                setFrameRequest(request);
                return;
              }
              const { canvas: outputCanvas, evaluationMs, primaryDrawMs } = painted;
              const rgbaAttemptId = request.rgbaAttemptId;
              const pngEncoder = !rgbaAttemptId && canEncodePngSnapshot(outputCanvas.width, outputCanvas.height)
                ? workerPngEncoderRef.current
                : null;
              const encodeStartedAt = performance.now();
              let payload: Record<string, unknown>;
              let readbackMs: number | null = null;
              if (rgbaAttemptId) {
                if (!request.readCanvas) {
                  const ctx = outputCanvas.getContext('2d');
                  if (!ctx) throw new Error('Cannot read the composed video frame.');
                  const rbStart = performance.now();
                  const pixels = ctx.getImageData(0, 0, outputCanvas.width, outputCanvas.height).data;
                  readbackMs = performance.now() - rbStart;
                  payload = {
                    rgbaAttemptId,
                    rgbaBytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
                  };
                } else {
                  payload = {
                    rgbaAttemptId,
                    rgbaCanvas: outputCanvas,
                    ...(request.readCanvas === 'rgb24' && { rgb24: true as const }),
                  };
                }
              } else if (pngEncoder) {
                const encoded = await pngEncoder.encode(outputCanvas, request);
                payload = { pngBytes: encoded.pngBytes };
              } else {
                const pngBytes = await canvasToPngBytes(outputCanvas);
                payload = { pngBytes };
              }
              if (cancelledJobIdsRef.current.has(request.jobId) || activeFrameRef.current !== request) {
                captureInFlightRef.current = false;
                return;
              }
              const readyAt = performance.now();
              const captureTiming = {
                evaluationMs,
                primaryDrawMs,
                stageCaptureMs: 0,
                outputCompositionMs: 0,
                ...(readbackMs !== null && { pixelReadbackMs: readbackMs }),
                ...(!rgbaAttemptId && { pngCaptureEncodeMs: readyAt - encodeStartedAt }),
              };
              const rasterCapture = {
                paint: 'full' as const,
                composition: 'full-output' as const,
                readback: rgbaAttemptId ? ('full-raw' as const) : ('png' as const),
              };
              const sent = window.pandaStageHidden.frameReady({
                jobId: request.jobId,
                frameIndex: request.frameIndex,
                timeMs: request.timeMs,
                ...(request.shotId === undefined
                  ? {}
                  : { shotId: request.shotId, shotLocalTimeMs: request.shotLocalTimeMs }),
                width: outputCanvas.width,
                height: outputCanvas.height,
                captureTiming,
                rasterCapture,
                ...payload,
              } as Parameters<typeof window.pandaStageHidden.frameReady>[0]);
              if (sent && typeof (sent as Promise<unknown>).then === 'function') {
                await sent;
              }
              if (activeFrameRef.current === request) {
                activeFrameRef.current = null;
                activeFrameStartedAtRef.current = null;
              }
              captureInFlightRef.current = false;
            })
            .catch((error: unknown) => {
              if (activeFrameRef.current === request) {
                failFrame(request, error instanceof Error ? error : new Error(String(error)));
              } else {
                captureInFlightRef.current = false;
              }
            });
          return;
        }
        setFrameRequest(request);
      },
    );
    const removeEncodeAacListener = window.pandaStageHidden.onEncodeAac?.((request) => {
      void encodeAacWithWebCodecs(request).then(
        (result) => window.pandaStageHidden.aacEncoded?.(result),
        (err) => window.pandaStageHidden.aacEncoded?.({
          requestId: request.requestId,
          ok: false,
          error: err instanceof Error ? err.message : 'AAC encode failed.',
        }),
      );
    });
    const removeEncodeVideoBatchListener = window.pandaStageHidden.onEncodeVideoBatch?.((request) => {
      const coordinator = directBatchRef.current ?? (directBatchRef.current = new DirectBatchCoordinator());
      const deliver = window.pandaStageHidden.videoSegment;
      void coordinator.encodeBatch(request, request.streamSegments && deliver
        ? segment => deliver({ requestId: request.requestId, jobId: request.jobId, segment })
        : undefined).then(
        (result) => window.pandaStageHidden.videoBatchEncoded?.(result),
        (err) => window.pandaStageHidden.videoBatchEncoded?.({
          requestId: request.requestId,
          jobId: request.jobId,
          ok: false,
          error: err instanceof Error ? err.message : 'Direct video batch encode failed.',
        }),
      );
    });
    const removeEncodePngBatchListener = window.pandaStageHidden.onEncodePngBatch?.((request) => {
      const coordinator = directBatchRef.current ?? (directBatchRef.current = new DirectBatchCoordinator());
      void coordinator.encodePngBatch(request).then(
        (result) => window.pandaStageHidden.pngBatchEncoded?.(result),
        (err) => window.pandaStageHidden.pngBatchEncoded?.({
          requestId: request.requestId,
          jobId: request.jobId,
          ok: false,
          error: err instanceof Error ? err.message : 'Direct PNG batch encode failed.',
        }),
      );
    });
    const removeCancelListener = window.pandaStageHidden.onCancelExport(
      ({ jobId }) => {
        cancelledJobIdsRef.current.add(jobId);
        directBatchRef.current?.cancel(jobId);
        const cancellingLoadedJob = loadedJobIdRef.current === jobId;
        if (cancellingLoadedJob) {
          clearVideoFrameUrls();
          workerPngEncoderRef.current?.close(
            `Export Job ${jobId}: PNG encoding cancelled.`,
          );
          workerPngEncoderRef.current = null;
          surfacesRef.current = null;
          loadedFormalProjectRef.current = null;
          clearFormalAssetUrls();
          setFormalLoad(null);
        }
        if (loadedJobIdRef.current === jobId) {
          loadedJobIdRef.current = null;
        }
        if (pendingLoadRef.current?.jobId === jobId) {
          pendingLoadRef.current = null;
        }
        if (pendingFormalLoadRef.current?.jobId === jobId) {
          pendingFormalLoadRef.current = null;
        }
        if (activeFrameRef.current?.jobId === jobId) {
          activeFrameRef.current = null;
          activeFrameStartedAtRef.current = null;
          captureInFlightRef.current = false;
          setFrameRequest(null);
        }
      },
    );
    const closeEncoderOnPageHide = () => {
      clearFormalAssetUrls();
      directSessionRef.current?.dispose();
      directSessionRef.current = null;
      directBatchRef.current?.dispose();
      directBatchRef.current = null;
      workerPngEncoderRef.current?.close('Hidden export page is closing.');
      workerPngEncoderRef.current = null;
    };
    window.addEventListener('pagehide', closeEncoderOnPageHide, { once: true });

    return () => {
      clearVideoFrameUrls();
      clearFormalAssetUrls();
      window.removeEventListener('pagehide', closeEncoderOnPageHide);
      directSessionRef.current?.dispose();
      directSessionRef.current = null;
      directBatchRef.current?.dispose();
      directBatchRef.current = null;
      workerPngEncoderRef.current?.close('Hidden export renderer unmounted.');
      workerPngEncoderRef.current = null;
      removeLoadListener();
      removeFormalLoadListener();
      removeFrameListener();
      removeEncodeAacListener?.();
      removeEncodeVideoBatchListener?.();
      removeEncodePngBatchListener?.();
      removeCancelListener();
    };
  }, [acknowledgeFormalLoad, acknowledgeLoad, clearFormalAssetUrls, clearVideoFrameUrls, failFrame]);

  const handleStageError = useCallback(
    (error: Error) => {
      const activeFrame = activeFrameRef.current;
      if (activeFrame) {
        failFrame(activeFrame, error);
      } else {
        console.error('Export renderer stage failed.', error);
      }
    },
    [failFrame],
  );

  const handleStageReady = useCallback((stageInstance: Konva.Stage) => {
    primaryStage.current = stageInstance;
    stageReadyRef.current = true;

    if (!readyAnnouncedRef.current) {
      readyAnnouncedRef.current = true;
      void window.pandaStageHidden
        .ready()
        .then((response) => {
          document.documentElement.dataset.ready = String(
            response.acknowledged,
          );
        })
        .catch((error: unknown) => {
          readyAnnouncedRef.current = false;
          document.documentElement.dataset.ready = 'false';
          console.error('Export renderer ready handshake failed.', error);
        });
    }

    const pendingLoad = pendingLoadRef.current;
    if (pendingLoad) {
      pendingLoadRef.current = null;
      acknowledgeLoad(pendingLoad);
    }
    const pendingFormalLoad = pendingFormalLoadRef.current;
    const stage = document.querySelector<HTMLElement>('[data-editorial-primary] [data-testid="stage-renderer"]');
    const outgoingElement = transition ? document.querySelector<HTMLElement>('[data-editorial-outgoing] [data-testid="stage-renderer"]') : null;
    if (pendingFormalLoad) {
      const token = `${pendingFormalLoad.jobId}:initial`;
      if (!stage || stage.dataset.stageRenderToken !== token ||
        (exportStageDrawMode === 'explicit-sync' && stage.dataset.stageDrawnRenderToken !== token) ||
        transition && (!outgoingStage.current || outgoingElement?.dataset.stageRenderToken !== token ||
          exportStageDrawMode === 'explicit-sync' && outgoingElement.dataset.stageDrawnRenderToken !== token)) return;
      pendingFormalLoadRef.current = null;
      acknowledgeFormalLoad(pendingFormalLoad);
    }

    const activeFrame = activeFrameRef.current;
    if (!activeFrame || captureInFlightRef.current) {
      return;
    }
    captureInFlightRef.current = true;

    if (!stage) {
      failFrame(activeFrame, new Error('Hidden stage element not found.'));
      return;
    }
    const readiness = readExportStageReadiness(stage);
    const exactFrameReady = isExactExportFrameReady(readiness, activeFrame);
    const layerCount = stageInstance.getLayers().length;
    const exactFrameDrawn =
      exportStageDrawMode !== 'explicit-sync' ||
      (isExactExportFrameDrawn(readiness, activeFrame) &&
        Number(stage.dataset.stageDrawnLayerCount) === layerCount);
    const outgoingReady = !transition || !!outgoing && !!outgoingStage.current && !!outgoingElement &&
      isOutgoingExportFrameReady(readExportStageReadiness(outgoingElement), activeFrame, outgoing.evaluatedShot, exportStageDrawMode);
    if (!exactFrameReady || !exactFrameDrawn || !outgoingReady) {
      captureInFlightRef.current = false;
      return;
    }
    if (layerCount === 0) {
      failFrame(activeFrame, new Error('Hidden export Stage has no output layers.'));
      return;
    }
    // Capture the already drawn output canvas, compositing all layers when needed.
    const stageCaptureStartedAt = performance.now();
    const stageCapture = captureExportStageCanvas(stageInstance);
    const canvas = stageCapture.canvas;
    const stageCaptureMs = performance.now() - stageCaptureStartedAt;
    if (!canvas) {
      failFrame(activeFrame, new Error('隐藏舞台 Canvas 不存在。'));
      return;
    }
    let outputCanvas: HTMLCanvasElement;
    let composition: ExportRasterCapture['composition'] = 'full-output';
    const outputCompositionStartedAt = performance.now();
    try {
      const surfaces = surfacesRef.current ?? (surfacesRef.current = new ExportOutputSurfaces());
      const priorCanvas = transition && outgoingStage.current ? captureExportStageCanvas(outgoingStage.current).canvas : null;
      if (transition && !priorCanvas) throw new Error('缺少过渡前镜头画面。');
      const visible = transition && priorCanvas ? compositeEditorialCanvases(priorCanvas, canvas, transition, stageCapture.subtitleCanvas) : canvas;
      outputCanvas = composeCapturedExportOutput(visible, surfaces, {
        authorWidth: formalRequest?.stageSize?.width ?? project.width,
        authorHeight: formalRequest?.stageSize?.height ?? project.height,
        settings: formalRequest?.renderSettings,
        observationRegion: formalRequest?.observationRegion,
        actorCrop: formalRequest?.actorCrop,
        localizedObservationComposite: exportDirtyRects && !transition,
        onComposition: mode => { composition = mode; },
        directOutput,
      });
    } catch (error) {
      failFrame(activeFrame, error);
      return;
    }
    const pngEncodingStartedAt = performance.now();
    const outputCompositionMs = pngEncodingStartedAt - outputCompositionStartedAt;
    const rgbaAttemptId = activeFrame.rgbaAttemptId;
    const pngEncoder = !rgbaAttemptId && canEncodePngSnapshot(outputCanvas.width, outputCanvas.height)
      ? workerPngEncoderRef.current : null;
    let activePngMode = rgbaAttemptId ? null : pngEncoder ? 'worker-png' : 'legacy-blob';
    const legacyPng = () => canvasToPngBytes(outputCanvas).then(pngBytes => ({
      payload: { pngBytes }, timing: null, readbackMs: null,
    }));
    const encoding = rgbaAttemptId
      ? Promise.resolve().then(() => {
          const readStartedAt = performance.now();
          const rgbaBaseFrameIndex = activeFrame.rgbaBaseFrameIndex;
          if (canvas === outputCanvas && rgbaBaseFrameIndex !== undefined && stage.dataset.stageRasterPatch &&
              stage.dataset.stagePreviousDrawnRenderToken === exportFrameRenderToken({
                jobId: activeFrame.jobId, frameIndex: rgbaBaseFrameIndex,
              })) {
            const context = outputCanvas.getContext('2d');
            if (!context) throw new Error('Cannot read the composed video frame.');
            const bounds = JSON.parse(stage.dataset.stageRasterPatch) as { x: number; y: number; width: number; height: number } | null;
            const patch = bounds ? context.getImageData(bounds.x, bounds.y, bounds.width, bounds.height).data : null;
            return { payload: { rgbaAttemptId, rgbaBaseFrameIndex, rgbaPatch: bounds && patch
              ? { ...bounds, bytes: new Uint8Array(patch.buffer, patch.byteOffset, patch.byteLength) } : null },
              timing: null, readbackMs: bounds && patch ? performance.now() - readStartedAt : null };
          }
          if (!activeFrame.readCanvas) {
            const context = outputCanvas.getContext('2d');
            if (!context) throw new Error('Cannot read the composed video frame.');
            const pixels = context.getImageData(0, 0, outputCanvas.width, outputCanvas.height).data;
            return { payload: { rgbaAttemptId, rgbaBytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength) },
              timing: null, readbackMs: performance.now() - readStartedAt };
          }
          // Let preload read the same surface synchronously, avoiding a full
          // RGBA clone through contextBridge before the IPC send.
          return { payload: { rgbaAttemptId, rgbaCanvas: outputCanvas, ...(activeFrame.readCanvas === 'rgb24' && { rgb24: true as const }) }, timing: null, readbackMs: null };
        })
      : pngEncoder
        ? pngEncoder.encode(outputCanvas, activeFrame)
          .then((result) => ({ payload: { pngBytes: result.pngBytes }, timing: result.timing, readbackMs: null }))
          .catch(error => {
            // One capture owns the canvas until its response. A failed Worker
            // can retry those same pixels without changing the draw clock.
            if (workerPngEncoderRef.current !== pngEncoder || activeFrameRef.current !== activeFrame ||
                cancelledJobIdsRef.current.has(activeFrame.jobId)) throw error;
            workerPngEncoderRef.current = null;
            pngEncoder.close();
            activePngMode = 'legacy-blob';
            return legacyPng();
          })
        : legacyPng();
    void encoding
      .then(async ({ payload, timing, readbackMs }) => {
        if (
          cancelledJobIdsRef.current.has(activeFrame.jobId) ||
          activeFrameRef.current !== activeFrame
        ) {
          return;
        }
        const readyAt = formalRequest || exportFrameTimingEnabled ? performance.now() : 0;
        const token = exportFrameRenderToken(activeFrame);
        const exactDraw = (element: HTMLElement | null | undefined) => {
          if (exportStageDrawMode !== 'explicit-sync' || element?.dataset.stageDrawnRenderToken !== token) return undefined;
          const value = element.dataset.stageDrawDurationMs;
          if (!value) return undefined;
          const duration = Number(value);
          return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
        };
        const primaryDrawMs = exactDraw(stage);
        const outgoingDrawMs = transition ? exactDraw(outgoingElement) : undefined;
        const captureTiming = formalRequest ? {
          ...(evaluationToken === token && evaluateMs !== null ? { evaluationMs: evaluateMs } : {}),
          ...(primaryDrawMs !== undefined && { primaryDrawMs }),
          ...(outgoingDrawMs !== undefined && { outgoingDrawMs }),
          stageCaptureMs, outputCompositionMs,
          ...(readbackMs !== null && { pixelReadbackMs: readbackMs }),
          // PNG snapshot/blob/encoding is a combined boundary. It does not
          // establish a separate GPU pixel readback duration.
          ...(!rgbaAttemptId && { pngCaptureEncodeMs: readyAt - pngEncodingStartedAt }),
        } : undefined;
        const paint = exportStageDrawMode !== 'explicit-sync' || stage.dataset.stageDrawnRenderToken !== token ? 'unknown' :
          transition || stageCapture.strategy !== 'drawn-output-layer' ? 'full' :
          stage.dataset.stageDirtyPaintMode === 'partial' ? 'clipped' :
          stage.dataset.stageDirtyPaintMode === 'reused' ? 'unchanged' :
          stage.dataset.stageDirtyPaintMode === 'full' ? 'full' : 'unknown';
        const rasterCapture: ExportRasterCapture = { paint, composition,
          readback: 'rgbaPatch' in payload ? payload.rgbaPatch ? 'patch-raw' : 'unchanged-raw' : rgbaAttemptId ? 'full-raw' : 'png' };
        const frameIdentity = {
          jobId: activeFrame.jobId, frameIndex: activeFrame.frameIndex, timeMs: activeFrame.timeMs,
          width: outputCanvas.width, height: outputCanvas.height, ...(captureTiming && { captureTiming, rasterCapture }),
        };
        let canvasReadMs: number | undefined;
        if ('rgbaPatch' in payload) {
          if (!activeFrame.shotId || activeFrame.shotLocalTimeMs === undefined) throw Error('Raster patch requires exact Shot identity.');
          canvasReadMs = await window.pandaStageHidden.frameReady({ ...frameIdentity, shotId: activeFrame.shotId,
            shotLocalTimeMs: activeFrame.shotLocalTimeMs, ...payload });
        } else {
          canvasReadMs = await window.pandaStageHidden.frameReady({ ...frameIdentity,
            ...(activeFrame.shotId !== undefined && { shotId: activeFrame.shotId, shotLocalTimeMs: activeFrame.shotLocalTimeMs }),
            ...payload });
        }
        if (activeFrameRef.current !== activeFrame || cancelledJobIdsRef.current.has(activeFrame.jobId)) return;
        if (exportFrameTimingEnabled) {
          const stageDuration = (key: string): number | null => {
            const value = Number(stage.dataset[key]);
            return Number.isFinite(value) ? value : null;
          };
          console.info(
            'PANDA_STAGE_O1_FRAME ' +
              JSON.stringify({
                jobId: activeFrame.jobId,
                frameIndex: activeFrame.frameIndex,
                timeMs: activeFrame.timeMs,
                shotId: activeFrame.shotId ?? null,
                shotLocalTimeMs: activeFrame.shotLocalTimeMs ?? null,
                drawMode: exportStageDrawMode,
                evaluateMs,
                readyGateMs: stageDuration('stageReadyWaitMs'),
                fontWaitMs: stageDuration('stageFontWaitMs'),
                synchronousDrawMs: stageDuration('stageDrawDurationMs'),
                stageCaptureMs,
                outputCompositionMs,
                captureStrategy: stageCapture.strategy,
                outputRasterMode: directOutput ? 'target' : 'author',
                sourceRasterWidth: canvas.width,
                sourceRasterHeight: canvas.height,
                pngMode: activePngMode,
                framePayload: 'rgbaPatch' in payload ? 'rgba8-patch' : rgbaAttemptId ? 'rgba8' : 'png',
                transportBytes: 'rgbaPatch' in payload ? payload.rgbaPatch?.bytes.byteLength ?? 0 :
                  'pngBytes' in payload ? payload.pngBytes.byteLength :
                  outputCanvas.width * outputCanvas.height * (activeFrame.readCanvas === 'rgb24' ? 3 : 4),
                pixelReadbackMs: canvasReadMs ?? readbackMs,
                requestToPayloadMs: activeFrameStartedAtRef.current === null ? null
                  : readyAt + (canvasReadMs ?? 0) - activeFrameStartedAtRef.current,
                pngEncodeMs: rgbaAttemptId ? null : timing?.workerEncodeMs ?? readyAt - pngEncodingStartedAt,
                pngSnapshotMs: timing?.snapshotMs ?? null,
                pngTransferDispatchMs: timing?.transferDispatchMs ?? null,
                workerDrawMs: timing?.workerDrawMs ?? null,
                workerConvertToBlobMs: timing?.convertToBlobMs ?? null,
                workerArrayBufferMs: timing?.arrayBufferMs ?? null,
                workerEncodeMs: timing?.workerEncodeMs ?? null,
                workerReturnMs: timing?.workerReturnMs ?? null,
                workerRoundTripMs: timing?.workerRoundTripMs ?? null,
                requestToPngMs:
                  rgbaAttemptId || activeFrameStartedAtRef.current === null
                    ? null
                    : readyAt - activeFrameStartedAtRef.current,
              }),
          );
        }
        activeFrameRef.current = null;
        activeFrameStartedAtRef.current = null;
        captureInFlightRef.current = false;
      })
      .catch((error: unknown) => {
        if (activeFrameRef.current === activeFrame) failFrame(activeFrame, error);
      });
  }, [acknowledgeFormalLoad, acknowledgeLoad, directOutput, evaluateMs, evaluationToken, failFrame, formalRequest, frameRequest, outgoing, project.height, project.width, transition]);

  return (
    <main className="hidden-stage-shell">
      <div data-editorial-primary style={{ display: 'contents' }}>
      <CanvasStage
        assetUrls={exportAssetUrls}
        caption={formalRequest?.outputLayerId || editorialCaptions !== undefined ? null : subtitle?.text ?? null}
        evaluatedShot={evaluatedShot}
        camera={camera}
        captionStyle={captionStyle}
        captions={editorialCaptions ?? captions}
        overlayCaptions={overlayCaptions}
        showStageLabel={false}
        solidClear={formalRequest?.solidClear}
        stageSize={formalRequest?.stageSize}
        drawMode={exportStageDrawMode}
        directOutput={directOutput}
        dirtyRectScope={(exportDirtyRects || formalRequest?.followObservation) && exportStageDrawMode === 'explicit-sync'
          ? formalRequest?.jobId : undefined}
        onError={handleStageError}
        onReady={handleStageReady}
        project={project}
        renderToken={
          frameRequest
            ? `${frameRequest.jobId}:${frameRequest.frameIndex}`
            : formalRequest ? `${formalRequest.jobId}:initial` : 'initial'
        }
      />
      </div>
      {transition && outgoing && <div data-editorial-outgoing style={{ position: 'absolute', inset: 0, opacity: 0, pointerEvents: 'none' }}>
        <CanvasStage assetUrls={exportAssetUrls} caption={outgoingEditorialCaptions !== undefined ? null : outgoing.subtitle?.text ?? null} evaluatedShot={outgoing.evaluatedShot}
          camera={outgoing.camera} captionStyle={resolveProductPreviewSubtitleStyle(project, outgoing.subtitle)} captions={outgoingEditorialCaptions ?? outgoing.captions}
          showStageLabel={false} solidClear={formalRequest?.solidClear} stageSize={formalRequest?.stageSize}
          drawMode={exportStageDrawMode} directOutput={directOutput} onError={handleStageError}
          onReady={stage => { outgoingStage.current = stage; if (primaryStage.current) handleStageReady(primaryStage.current); }}
          project={project} renderToken={frameRequest ? `${frameRequest.jobId}:${frameRequest.frameIndex}`
            : formalRequest ? `${formalRequest.jobId}:initial` : 'initial'} />
      </div>}
    </main>
  );
}
