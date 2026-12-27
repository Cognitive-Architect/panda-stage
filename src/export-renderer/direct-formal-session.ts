import {
  mapProjectTime,
  prepareShotCamera,
  resolveExportFrameAuthoringTime,
  type CameraView,
  type Shot,
} from '../domain';
import { resolveCompositionDialogues } from '../domain/composition-playback';
import { resolveCharacterPropOcclusionSplits } from '../domain/selectors/propOcclusionSplit';
import { sequenceSubtitleCaptions } from '../domain/services/EditorialPresentationService';
import { fitExportRectangle } from '../shared/export-output-profile';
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
import type { DirectExportViewport } from '../shared/stage/direct-export-viewport';
import { STAGE_CAPTION_SAFE_AREA } from '../shared/stage/layout';
import {
  buildStageRenderModel,
  type StageAssetUrlMap,
} from '../shared/stage/render-model';
import { canDirectPaintModel } from '../renderer/stage/direct-painter/canDirectPaint';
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
  private readonly painter = new DirectStagePainter();
  private canvas: HTMLCanvasElement | null = null;
  private request: ExportLoadFormalRequest | null = null;
  private assetUrls: StageAssetUrlMap = {};
  private mediaReady: Promise<void> = Promise.resolve();
  private readonly shotCache = new Map<string, ShotDerivedCache>();
  private readonly loadedFontKeys = new Set<string>();
  private eligibleForJob = false;

  loadFormal(request: ExportLoadFormalRequest, assetUrls: StageAssetUrlMap): void {
    this.request = request;
    this.assetUrls = assetUrls;
    this.shotCache.clear();
    this.painter.clearCaches();

    // Exclude special observation / crop / single-layer isolation modes from headless bypass for now.
    this.eligibleForJob =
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
    let entry = this.shotCache.get(shot.id);
    if (entry) return entry;
    const project = this.request!.project;
    const captionShot: Shot = { ...shot, dialogues: resolveCompositionDialogues(project, shot) };
    const cues = buildDialogueSubtitleCues(captionShot.dialogues);
    const cameraAt = prepareShotCamera(project, shot, this.request!.cameraMode);
    const authoringClock = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid';
    const hasMaskTargets = shot.layers.some((layer) => Boolean(layer.maskTargets?.length));
    entry = { captionShot, cues, cameraAt, authoringClock, hasMaskTargets };
    this.shotCache.set(shot.id, entry);
    return entry;
  }

  private computeDirectViewport(authorWidth: number, authorHeight: number): DirectExportViewport | null {
    const settings = this.request?.renderSettings;
    if (!settings) return null;
    const fit = 'fit' in settings ? settings.fit : 'fit';
    const cropPosition = 'cropPosition' in settings ? settings.cropPosition : 'center';
    const rect = fitExportRectangle(authorWidth, authorHeight, settings.width, settings.height, fit, cropPosition);
    const transparent = 'transparent' in settings && Boolean(settings.transparent);
    const background = 'background' in settings ? settings.background : undefined;
    const needsFill = !transparent && (Boolean(background) || rect.x !== 0 || rect.y !== 0 || rect.width !== settings.width || rect.height !== settings.height);
    return {
      width: settings.width,
      height: settings.height,
      x: rect.x,
      y: rect.y,
      scale: rect.width / authorWidth,
      ...(needsFill ? { fill: background ?? '#000000' } : {}),
    };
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
    const shot = position.shot;
    if (!shot || position.transition) return null;

    const shotInfo = this.getShotCache(shot);
    if (shotInfo.hasMaskTargets) return null;

    const sampleTimeMs = frame.compositionSampleTimeMs ?? frame.shotLocalTimeMs ?? position.shotLocalTimeMs;
    const { evaluatedShot } = evaluateFormalExportFrame(
      project,
      shot,
      sampleTimeMs,
      shotInfo.cues,
      request.dialogueSilence,
    );
    const cameraTimeMs = shotInfo.authoringClock
      ? resolveExportFrameAuthoringTime(evaluatedShot.timeMs, shot.durationMs)
      : evaluatedShot.timeMs;
    const camera: CameraView | null = shotInfo.cameraAt(cameraTimeMs);
    const model = buildStageRenderModel(project, evaluatedShot, this.assetUrls, undefined, { camera });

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

    const check = canDirectPaintModel(model, {
      hasTransition: Boolean(position.transition),
      hasCoverageMasks: shotInfo.hasMaskTargets,
      hasOcclusionSplits,
    });
    if (!check.supported) return null;

    // Resolve captions (editorial sequence vs shot dialogue).
    const editorial = sequenceSubtitleCaptions(project, frame.timeMs);
    const activeSequence = project.activeEditorialSequenceId
      ? project.editorialSequences?.find((s) => s.id === project.activeEditorialSequenceId)
      : undefined;
    const subtitleViewport = activeSequence?.subtitleViewport;
    const captionArea = subtitleViewport
      ? presentationCaptionArea(project.width, project.height, subtitleViewport)
      : STAGE_CAPTION_SAFE_AREA;
    const defaultAnchorY = subtitleViewport?.subtitleAnchorY;

    let captions: ActiveSubtitleCaption[] | undefined;
    let overlayCaptions: ActiveSubtitleCaption[] | undefined;
    if (editorial !== undefined) {
      if (subtitleViewport) overlayCaptions = [...editorial];
      else captions = [...editorial];
    } else {
      captions = resolveActiveSubtitleCaptions(
        project.subtitleStyles,
        shotInfo.cues,
        evaluatedShot.timeMs,
        shotInfo.captionShot,
        project.characters,
      );
    }

    const evaluationMs = performance.now() - evalStart;

    await this.mediaReady;
    // Verify every needed image bitmap is present in the resident pool.
    for (const layer of model.layers) {
      if (!layer.render.visible) continue;
      for (const part of layer.parts) {
        if (part.render.visible && part.asset.id && !this.painter.hasAsset(part.asset.id)) {
          return null;
        }
      }
    }
    await this.ensureFontsReady(captions, captionArea);
    await this.ensureFontsReady(overlayCaptions, captionArea);

    const directOutput = this.computeDirectViewport(model.width, model.height);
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
    this.painter.paintFrame(this.canvas, model, {
      camera,
      solidClear: Boolean(request.solidClear),
      directOutput,
      captions,
      overlayCaptions,
      captionArea,
      defaultAnchorY,
    });
    const primaryDrawMs = performance.now() - drawStart;

    return { canvas: this.canvas, evaluationMs, primaryDrawMs };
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
