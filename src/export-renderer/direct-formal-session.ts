import { compositeEditorialCanvases } from './editorial-transition-canvas';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { prepareShotCamera } from '../domain/shot-camera';
import { resolveExportFrameAuthoringTime } from '../domain/timeline/frame-grid';
import type { Shot } from '../domain/models/shot';
import { resolveCompositionDialogues } from '../domain/composition-playback';
import { resolveCharacterPropOcclusionSplits } from '../domain/selectors/propOcclusionSplit';
import { sequenceSubtitleCaptions } from '../domain/services/EditorialPresentationService';
import type {
  ExportLoadFormalRequest,
  ExportRenderFrameRequest,
} from '../shared/export-types';
import {
  buildDialogueSubtitleCues,
  resolveActiveSubtitleCaptions,
  type ActiveSubtitleCaption,
} from '../shared/preview/dialogue-subtitle';
import {
  DEFAULT_SUBTITLE_STYLE,
  layoutSubtitleText,
  presentationCaptionArea,
  subtitleStyleOrDefault,
  type CaptionArea,
} from '../shared/preview/subtitle-layout';
import { computeDirectViewport } from '../shared/stage/direct-export-viewport';
import { STAGE_CAPTION_SAFE_AREA } from '../shared/stage/layout';
import {
  buildStageRenderModel,
  type StageAssetUrlMap,
} from '../shared/stage/render-model';
import { canDirectPaintModel, resolveDirectMasks } from '../renderer/stage/direct-painter/canDirectPaint';
import { DirectStagePainter } from '../renderer/stage/direct-painter/DirectStagePainter';
import { evaluateFormalExportFrame } from './evaluateExportShotAtTime';

interface ShotDerivedCache {
  readonly captionShot: Shot;
  readonly cues: ReturnType<typeof buildDialogueSubtitleCues>;
  readonly cameraAt: ReturnType<typeof prepareShotCamera>;
  readonly authoringClock: boolean;
  readonly hasMaskTargets: boolean;
}

export interface DirectFormalPaintResult {
  readonly canvas: HTMLCanvasElement;
  readonly evaluationMs: number;
  readonly primaryDrawMs: number;
}

/**
 * Headless formal export session powered by DirectStagePainter.
 *
 * Bypasses React 19 state updates, virtual DOM diffing, react-konva, and
 * Konva scene graph reconciliation completely for every eligible frame,
 * returning null so the caller transparently falls back to Konva for any
 * unsupported feature (coverage masks, effect stacks, transitions, FLA graphics).
 */
export class DirectFormalSession {
  private readonly painter = new DirectStagePainter(true);
  private canvas: HTMLCanvasElement | null = null;
  private request: ExportLoadFormalRequest | null = null;
  private assetUrls: StageAssetUrlMap = {};
  private mediaReady: Promise<void> = Promise.resolve();
  private readonly shotCache = new Map<Shot, ShotDerivedCache>();
  private readonly loadedFontKeys = new Set<string>();
  private eligibleForJob = false;

  loadFormal(request: ExportLoadFormalRequest, assetUrls: StageAssetUrlMap): void {
    this.request = request;
    this.assetUrls = assetUrls;
    this.shotCache.clear();
    this.painter.clearCaches();

    // Exclude special observation / crop / single-layer isolation modes from headless bypass for now.
    this.eligibleForJob =
      !request.preserveAuthorRaster &&
      !request.observationRegion &&
      !request.actorCrop &&
      !request.outputLayerId &&
      !request.stageSize;

    if (!this.eligibleForJob) {
      this.mediaReady = Promise.resolve();
      return;
    }

    this.mediaReady = this.painter.loadMediaUrls(assetUrls);
  }

  private getShotCache(shot: Shot): ShotDerivedCache {
    let entry = this.shotCache.get(shot);
    if (entry) return entry;
    const project = this.request!.project;
    const captionShot: Shot = { ...shot, dialogues: resolveCompositionDialogues(project, shot) };
    const cues = buildDialogueSubtitleCues(captionShot.dialogues);
    const cameraAt = prepareShotCamera(project, shot, this.request!.cameraMode);
    const authoringClock = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid';
    const hasMaskTargets = shot.layers.some((layer) => Boolean(layer.maskTargets?.length));
    entry = { captionShot, cues, cameraAt, authoringClock, hasMaskTargets };
    this.shotCache.set(shot, entry);
    return entry;
  }

  private async ensureFontsReady(
    captions: readonly ActiveSubtitleCaption[] | undefined,
    area: CaptionArea,
  ): Promise<void> {
    if (!captions?.length || typeof document === 'undefined' || !document.fonts) return;
    for (const caption of captions) {
      if (!caption.text.trim()) continue;
      const resolved = subtitleStyleOrDefault(caption.style);
      const layout = layoutSubtitleText(caption.text, resolved, area);
      if (!layout.text) continue;
      const fontFamily = resolved.fontFamily ?? DEFAULT_SUBTITLE_STYLE.fontFamily;
      const descriptor = `${layout.fontSize}px ${fontFamily}`;
      const key = `${descriptor}\0${layout.text}`;
      if (this.loadedFontKeys.has(key)) continue;
      await document.fonts.load(descriptor, layout.text);
      await document.fonts.ready;
      if (this.loadedFontKeys.size > 64) this.loadedFontKeys.clear();
      this.loadedFontKeys.add(key);
    }
  }

  /**
   * Attempt to evaluate and paint `frame` headlessly via DirectStagePainter.
   * Returns `null` if the frame uses a feature requiring legacy Konva fallback.
   */
  async tryPaintFrame(
    frame: ExportRenderFrameRequest,
    hasVideoFrames: boolean,
  ): Promise<DirectFormalPaintResult | null> {
    const request = this.request;
    if (!this.eligibleForJob || !request || hasVideoFrames) return null;
    if (frame.rgbaBaseFrameIndex !== undefined) return null;

    const evalStart = performance.now();
    const project = request.project;
    const position = mapProjectTime(project, frame.timeMs);
    if (!position.shot) return null;
    const current = this.prepareSide(request, frame, position.shot,
      frame.shotLocalTimeMs ?? position.shotLocalTimeMs, position.occurrenceId, false);
    if (!current) return null;
    const { model, options } = current;
    const { directOutput, captionArea, defaultAnchorY } = options;
    const transition = position.transition;
    // Composition (especially a wipe) belongs in author space. Keep cropped,
    // letterboxed or resampled transitions on the existing composition path.
    if (transition && directOutput && (directOutput.scale !== 1 || directOutput.fill ||
        directOutput.x || directOutput.y || directOutput.width !== model.width ||
        directOutput.height !== model.height)) return null;
    const prior = transition && this.prepareSide(request, frame, transition.outgoingShot,
      transition.outgoingTimeMs, transition.outgoingOccurrenceId, true);
    if (transition && !prior) return null;
    const overlay = transition && sequenceSubtitleCaptions(project, frame.timeMs, 'overlay');
    const evaluationMs = performance.now() - evalStart;

    await this.mediaReady;
    if (request !== this.request) return null;
    // Verify every needed image bitmap is present in the resident pool.
    for (const layer of prior ? [...model.layers, ...prior.model.layers] : model.layers) {
      if (!layer.render.visible) continue;
      if (layer.visual?.flaGraphic) {
        if (!layer.visual.flaGraphic.resourceAssetIds.every((id) => this.painter.hasAsset(id))) {
          return null;
        }
        continue;
      }
      for (const part of layer.parts) {
        if (part.render.visible && !this.painter.hasPartAssets(part)) {
          return null;
        }
      }
    }
    await this.ensureFontsReady(options.captions, captionArea);
    if (prior) await this.ensureFontsReady(prior.options.captions, captionArea);
    if (overlay?.length) await this.ensureFontsReady(overlay, captionArea);
    if (request !== this.request) return null;

    const outWidth = directOutput?.width ?? model.width;
    const outHeight = directOutput?.height ?? model.height;
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
    }
    if (this.canvas.width !== outWidth || this.canvas.height !== outHeight) {
      this.canvas.width = outWidth;
      this.canvas.height = outHeight;
    }

    const drawStart = performance.now();
    this.painter.paintFrame(this.canvas, model, options);
    let canvas = this.canvas;
    if (transition && prior) {
      const outgoing = document.createElement('canvas');
      this.painter.paintFrame(outgoing, prior.model, prior.options);
      const subtitle = overlay?.length ? document.createElement('canvas') : undefined;
      if (subtitle) this.painter.paintFrame(subtitle, { ...model, layers: [] }, {
        captions: overlay, captionArea, defaultAnchorY,
      });
      canvas = compositeEditorialCanvases(outgoing, canvas, transition, subtitle);
    }
    const primaryDrawMs = performance.now() - drawStart;
    return { canvas, evaluationMs, primaryDrawMs };
  }

  private prepareSide(request: ExportLoadFormalRequest, frame: ExportRenderFrameRequest, shot: Shot,
    sampleTimeMs: number, occurrenceId: string | undefined, outgoing: boolean) {
    const project = request.project;
    const shotInfo = this.getShotCache(shot);
    if (shotInfo.hasMaskTargets && request.outputLayerId) return null;

    const { evaluatedShot } = evaluateFormalExportFrame(
      project,
      shot,
      sampleTimeMs,
      shotInfo.cues,
      request.dialogueSilence,
      request.outputLayerId,
      outgoing ? undefined : frame.compositionSampleTimeMs,
      occurrenceId,
    );
    const cameraTimeMs = shotInfo.authoringClock
      ? resolveExportFrameAuthoringTime(evaluatedShot.timeMs, shot.durationMs)
      : evaluatedShot.timeMs;
    const camera = shotInfo.cameraAt(cameraTimeMs);
    const model = buildStageRenderModel(project, evaluatedShot, this.assetUrls, undefined, { camera, collectCandidates: false });

    // Check for character-prop occlusion splits (fallback to Konva when active).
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

    const directOutput = request.renderSettings && computeDirectViewport(model.width, model.height, request.renderSettings);
    if (shotInfo.hasMaskTargets) resolveDirectMasks(model, camera, project.assets);
    const check = canDirectPaintModel(model, {
      hasCoverageMasks: shotInfo.hasMaskTargets,
      hasOcclusionSplits,
      hasExplicitBackground: Boolean(directOutput?.fill),
    });
    if (!check.supported) return null;

    // Resolve captions (editorial sequence vs shot dialogue).
    const editorial = sequenceSubtitleCaptions(project, frame.timeMs, outgoing ? 'outgoing' : 'incoming');
    const activeSequence = project.activeEditorialSequenceId
      ? project.editorialSequences?.find((s) => s.id === project.activeEditorialSequenceId)
      : undefined;
    const subtitleViewport = activeSequence?.subtitleViewport;
    const captionArea = subtitleViewport
      ? presentationCaptionArea(project.width, project.height, subtitleViewport)
      : STAGE_CAPTION_SAFE_AREA;
    const defaultAnchorY = subtitleViewport?.subtitleAnchorY;

    let captions: ActiveSubtitleCaption[] | undefined;
    if (editorial !== undefined) {
      // Per-side captions are laid out in author space, including portrait crops.
      captions = [...editorial];
    } else {
      captions = resolveActiveSubtitleCaptions(
        project.subtitleStyles,
        shotInfo.cues,
        evaluatedShot.timeMs,
        shotInfo.captionShot,
        project.characters,
      );
    }

    return { model, options: { camera, solidClear: Boolean(request.solidClear), occlusionSplit,
      directOutput, captions, captionArea, defaultAnchorY } };
  }

  reset(): void {
    this.request = null;
    this.eligibleForJob = false;
    this.shotCache.clear();
    this.painter.clearCaches();
  }

  dispose(): void {
    this.reset();
    this.painter.dispose();
    this.canvas = null;
  }
}
